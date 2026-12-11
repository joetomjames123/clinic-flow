-- Enforce 10-Day Safety Lock in Trash before permanent deletion of clinics and staff roles,
-- and ensure clinic_admin-only prescription deletion RPC is available for permanent purge after 10 days.

create or replace function public.permanently_delete_platform_clinic(p_hospital_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted_at timestamptz;
begin
  if not private.is_platform_admin() then
    raise exception 'Platform administrator permission is required' using errcode = '42501';
  end if;

  select nullif(trim(coalesce(configuration->>'deleted_at', '')), '')::timestamptz
  into v_deleted_at
  from public.hospitals
  where id = p_hospital_id;

  if not found then
    raise exception 'Clinic not found' using errcode = 'P0002';
  end if;

  if v_deleted_at is null or v_deleted_at > now() - interval '10 days' then
    raise exception '10-Day Hold active: clinics must remain in Trash for at least 10 days before permanent deletion'
      using errcode = '42501';
  end if;

  perform private.purge_hospital_internal(p_hospital_id);
end;
$$;

grant execute on function public.permanently_delete_platform_clinic(uuid) to authenticated;

drop function if exists public.permanently_delete_staff_user(uuid);
drop function if exists public.permanently_delete_staff_user(uuid, text, uuid);

create or replace function public.permanently_delete_staff_user(
  p_user_id uuid,
  p_role_code text default null,
  p_hospital_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role_code text := nullif(trim(coalesce(p_role_code, '')), '');
  v_target_hospital_id uuid := case when nullif(trim(coalesce(p_role_code, '')), '') = 'super_admin' then null else p_hospital_id end;
  v_email text;
  v_is_real_user boolean := false;
  v_invite_id uuid;
  v_invite_email text;
  v_invite_role_code text;
  v_invite_hospital_id uuid;
  v_invite_deleted_at timestamptz;
  v_auth_hospital_id uuid;
  v_membership_hospital_id uuid;
  v_membership_role_code text;
  v_actor_role text := 'clinic_admin';
  v_role_deleted_at timestamptz;
  v_next_hospital_id uuid;
  v_next_role_code text;
  v_still_super_admin boolean := false;
  v_has_any_remaining_role boolean := false;
begin
  select lower(trim(email)) into v_email
  from public.profiles
  where id = p_user_id;

  select it.id, lower(trim(it.email)), it.role_code, it.hospital_id, coalesce(it.deleted_at, it.expires_at)
  into v_invite_id, v_invite_email, v_invite_role_code, v_invite_hospital_id, v_invite_deleted_at
  from public.invite_tokens it
  where md5(it.token)::uuid = p_user_id
  order by it.created_at desc
  limit 1;

  v_is_real_user := (
    v_email is not null
    or exists (select 1 from auth.users u where u.id = p_user_id)
    or exists (select 1 from public.staff_roles sr where sr.user_id = p_user_id)
    or exists (select 1 from public.platform_admins pa where pa.user_id = p_user_id)
    or exists (select 1 from public.staff_memberships sm where sm.user_id = p_user_id)
  );

  if v_is_real_user and p_user_id = auth.uid() then
    raise exception 'You cannot delete your own account' using errcode = '22023';
  end if;

  if coalesce(v_email, v_invite_email) in ('clinic.admin@clinicflow.test', 'doctor@clinicflow.test', 'reception@clinicflow.test')
     or coalesce(v_email, v_invite_email) like '%super_admin%' then
    raise exception 'Cannot delete permanent test accounts' using errcode = '22023';
  end if;

  select m.hospital_id, m.role_code
  into v_membership_hospital_id, v_membership_role_code
  from public.staff_memberships m
  where m.user_id = p_user_id;

  v_auth_hospital_id := coalesce(v_target_hospital_id, v_invite_hospital_id, v_membership_hospital_id);
  if v_auth_hospital_id is null and v_is_real_user and v_role_code is distinct from 'super_admin' then
    select sr.hospital_id into v_auth_hospital_id
    from public.staff_roles sr
    where sr.user_id = p_user_id
      and (v_role_code is null or sr.role_code = v_role_code)
    order by sr.created_at
    limit 1;
  end if;

  if private.is_platform_admin() then
    v_actor_role := 'super_admin';
  elsif v_role_code is distinct from 'super_admin'
    and coalesce(v_invite_role_code, '') <> 'super_admin'
    and v_auth_hospital_id is not null
    and v_auth_hospital_id = private.current_hospital_id()
    and private.has_permission('people.manage') then
    v_actor_role := 'clinic_admin';
    v_target_hospital_id := coalesce(v_target_hospital_id, private.current_hospital_id());
  else
    raise exception 'Access denied: insufficient permissions to manage staff' using errcode = '42501';
  end if;

  if not v_is_real_user or v_invite_id is not null then
    if v_invite_deleted_at is null or v_invite_deleted_at > now() - interval '10 days' then
      raise exception '10-Day Hold active: users must remain in Trash for at least 10 days before permanent deletion'
        using errcode = '42501';
    end if;

    delete from public.invite_tokens
    where used_at is null
      and (
        md5(token)::uuid = p_user_id
        or (
          v_invite_email is not null
          and lower(trim(email)) = v_invite_email
          and role_code = coalesce(v_role_code, v_invite_role_code)
          and (
            (coalesce(v_role_code, v_invite_role_code) = 'super_admin' and hospital_id is null)
            or hospital_id = coalesce(v_target_hospital_id, v_invite_hospital_id)
          )
        )
      );

    if v_auth_hospital_id is not null then
      insert into public.audit_events (
        hospital_id, actor_user_id, actor_role, action, entity_type, entity_id
      ) values (
        v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.permanently_deleted', 'invite_token', p_user_id::text
      );
    end if;
    return;
  end if;

  if v_role_code = 'super_admin' then
    select pa.deleted_at into v_role_deleted_at
    from public.platform_admins pa
    where pa.user_id = p_user_id;
  elsif v_role_code is not null then
    select coalesce(sr.deleted_at, nullif(trim(coalesce(h.configuration->>'deleted_at', '')), '')::timestamptz, m.deleted_at)
    into v_role_deleted_at
    from public.staff_roles sr
    left join public.hospitals h on h.id = sr.hospital_id
    left join public.staff_memberships m on m.user_id = sr.user_id and m.hospital_id = sr.hospital_id
    where sr.user_id = p_user_id
      and sr.role_code = v_role_code
      and (v_target_hospital_id is null or sr.hospital_id = v_target_hospital_id)
    order by coalesce(sr.deleted_at, m.deleted_at) asc nulls last
    limit 1;
  else
    select coalesce(
      (select min(sr.deleted_at) from public.staff_roles sr where sr.user_id = p_user_id and (v_target_hospital_id is null or sr.hospital_id = v_target_hospital_id)),
      (select pa.deleted_at from public.platform_admins pa where pa.user_id = p_user_id),
      (select m.deleted_at from public.staff_memberships m where m.user_id = p_user_id)
    ) into v_role_deleted_at;
  end if;

  if v_role_deleted_at is null or v_role_deleted_at > now() - interval '10 days' then
    raise exception '10-Day Hold active: users must remain in Trash for at least 10 days before permanent deletion'
      using errcode = '42501';
  end if;

  if v_role_code = 'super_admin' then
    delete from public.platform_admins
    where user_id = p_user_id;

    if v_email is not null then
      delete from public.invite_tokens
      where lower(trim(email)) = v_email
        and role_code = 'super_admin'
        and hospital_id is null
        and used_at is null;
    end if;
  elsif v_role_code is not null then
    delete from public.staff_roles
    where user_id = p_user_id
      and role_code = v_role_code
      and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);

    if v_role_code = 'doctor' then
      update public.patient_care_teams pct
      set active = false
      from public.patients pat
      where pct.staff_user_id = p_user_id
        and pct.patient_id = pat.id
        and (v_target_hospital_id is null or pat.hospital_id = v_target_hospital_id);
    end if;

    if v_email is not null then
      delete from public.invite_tokens
      where lower(trim(email)) = v_email
        and role_code = v_role_code
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id)
        and used_at is null;
    end if;
  else
    delete from public.staff_roles
    where user_id = p_user_id
      and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);

    if v_target_hospital_id is null then
      delete from public.platform_admins
      where user_id = p_user_id;
    end if;

    update public.patient_care_teams pct
    set active = false
    from public.patients pat
    where pct.staff_user_id = p_user_id
      and pct.patient_id = pat.id
      and (v_target_hospital_id is null or pat.hospital_id = v_target_hospital_id);

    if v_email is not null then
      delete from public.invite_tokens
      where lower(trim(email)) = v_email
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);
    end if;
  end if;

  select sr.hospital_id, sr.role_code
  into v_next_hospital_id, v_next_role_code
  from public.staff_roles sr
  join public.hospitals h on h.id = sr.hospital_id
  where sr.user_id = p_user_id
    and sr.deleted_at is null
    and sr.role_code <> 'super_admin'
    and h.active = true
    and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
    and coalesce(h.configuration->>'purged', 'false') <> 'true'
  order by sr.created_at
  limit 1;

  select exists(
    select 1
    from public.platform_admins pa
    where pa.user_id = p_user_id
      and pa.active = true
      and pa.deleted_at is null
  ) into v_still_super_admin;

  v_has_any_remaining_role := (
    exists(select 1 from public.staff_roles sr where sr.user_id = p_user_id)
    or exists(select 1 from public.platform_admins pa where pa.user_id = p_user_id)
  );

  if v_next_hospital_id is not null or v_still_super_admin then
    if v_role_code is null
       or (v_role_code = 'super_admin' and v_membership_role_code = 'super_admin')
       or (
         v_membership_role_code = v_role_code
         and (v_target_hospital_id is null or v_membership_hospital_id = v_target_hospital_id)
       ) then
      if v_next_hospital_id is not null then
        update public.staff_memberships
        set hospital_id = v_next_hospital_id,
            role_code = v_next_role_code,
            facility_id = null,
            department_id = null,
            employee_number = case
              when hospital_id is distinct from v_next_hospital_id
                then private.next_staff_employee_number(v_next_hospital_id, v_next_role_code, p_user_id)
              else employee_number
            end,
            active = true,
            status = 'Active',
            deleted_at = null,
            updated_at = now()
        where user_id = p_user_id;
      else
        update public.staff_memberships
        set role_code = 'super_admin',
            active = true,
            status = 'Active',
            deleted_at = null,
            updated_at = now()
        where user_id = p_user_id;
      end if;
    end if;
  elsif v_has_any_remaining_role then
    update public.staff_memberships
    set active = false,
        status = 'Inactive',
        deleted_at = coalesce(deleted_at, now()),
        updated_at = now()
    where user_id = p_user_id;

    update auth.users
    set banned_until = '3000-01-01 00:00:00+00'::timestamptz,
        raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"banned": true, "deleted": true}'::jsonb,
        updated_at = now()
    where id = p_user_id;
  else
    update auth.users
    set banned_until = '3000-01-01 00:00:00+00'::timestamptz,
        encrypted_password = 'DELETED_' || md5(gen_random_uuid()::text || clock_timestamp()::text || p_user_id::text),
        raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"banned": true, "deleted": true, "permanently_deleted": true}'::jsonb,
        updated_at = now()
    where id = p_user_id;

    update public.staff_memberships
    set active = false,
        status = 'Inactive',
        deleted_at = coalesce(deleted_at, now()),
        updated_at = now()
    where user_id = p_user_id;

    begin
      delete from public.staff_memberships where user_id = p_user_id;
    exception when others then
      null;
    end;
  end if;

  if v_auth_hospital_id is not null and exists (select 1 from public.hospitals h where h.id = v_auth_hospital_id) then
    insert into public.audit_events (
      hospital_id, actor_user_id, actor_role, action, entity_type, entity_id
    ) values (
      v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.permanently_deleted', 'staff_membership', p_user_id::text
    );
  end if;
end;
$$;

grant execute on function public.permanently_delete_staff_user(uuid, text, uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
