-- Clean up roles and permissions when clinics are soft-deleted or permanently deleted,
-- and purge any lingering roles/invites left behind by previously deleted clinics.

-- 1. Shared helper to clear roles, invites, care teams, and active clinic permissions
-- when a clinic is soft-deleted (preserve snapshot for restore) or permanently deleted.
create or replace function private.cleanup_deleted_clinic_access(
  p_hospital_id uuid,
  p_preserve_for_restore boolean default true
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_roles jsonb;
  v_existing_snapshot boolean;
  v_member record;
  v_next_hospital_id uuid;
  v_next_role_code text;
  v_is_platform_admin boolean;
  v_any_active_hospital_id uuid;
begin
  if p_hospital_id is null then
    return;
  end if;

  if p_preserve_for_restore then
    select coalesce(h.configuration, '{}'::jsonb) ? 'deleted_staff_roles'
    into v_existing_snapshot
    from public.hospitals h
    where h.id = p_hospital_id;

    if not coalesce(v_existing_snapshot, false) then
      select coalesce(
        jsonb_agg(jsonb_build_object('user_id', sr.user_id, 'role_code', sr.role_code)),
        '[]'::jsonb
      )
      into v_roles
      from public.staff_roles sr
      where sr.hospital_id = p_hospital_id
        and sr.role_code <> 'super_admin';

      if coalesce(jsonb_array_length(v_roles), 0) > 0 then
        update public.hospitals
        set configuration = coalesce(configuration, '{}'::jsonb) || jsonb_build_object('deleted_staff_roles', v_roles)
        where id = p_hospital_id;
      end if;
    end if;
  end if;

  -- Remove all role switcher / role assignments for the deleted clinic
  delete from public.staff_roles
  where hospital_id = p_hospital_id;

  -- Revoke or delete pending invites belonging to the deleted clinic
  if p_preserve_for_restore then
    update public.invite_tokens
    set deleted_at = coalesce(deleted_at, now()),
        expires_at = least(coalesce(expires_at, now()), now())
    where hospital_id = p_hospital_id
      and (deleted_at is null or expires_at > now());
  else
    delete from public.invite_tokens
    where hospital_id = p_hospital_id;
  end if;

  -- Deactivate patient care team assignments for this clinic
  update public.patient_care_teams team
  set active = false
  from public.patients patient
  where team.patient_id = patient.id
    and patient.hospital_id = p_hospital_id
    and team.active;

  -- Reassign multi-clinic / platform-admin active sessions away from the deleted clinic,
  -- and revoke active membership permissions for users who only belonged to the deleted clinic.
  for v_member in
    select m.user_id, m.role_code
    from public.staff_memberships m
    where m.hospital_id = p_hospital_id
  loop
    select sr.hospital_id, sr.role_code
    into v_next_hospital_id, v_next_role_code
    from public.staff_roles sr
    join public.hospitals h on h.id = sr.hospital_id
    where sr.user_id = v_member.user_id
      and sr.hospital_id <> p_hospital_id
      and sr.role_code <> 'super_admin'
      and h.active = true
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
      and coalesce(h.configuration->>'purged', 'false') <> 'true'
    order by sr.created_at
    limit 1;

    select exists(
      select 1
      from public.platform_admins pa
      where pa.user_id = v_member.user_id
        and pa.active = true
    ) into v_is_platform_admin;

    if v_next_hospital_id is not null then
      update public.staff_memberships
      set hospital_id = v_next_hospital_id,
          role_code = case
            when v_is_platform_admin and v_member.role_code = 'super_admin' then 'super_admin'
            else v_next_role_code
          end,
          facility_id = null,
          department_id = null,
          active = true,
          deleted_at = null,
          status = 'Active',
          updated_at = now()
      where user_id = v_member.user_id;
    elsif v_is_platform_admin then
      if not p_preserve_for_restore then
        select h.id
        into v_any_active_hospital_id
        from public.hospitals h
        where h.id <> p_hospital_id
          and h.active = true
          and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
          and coalesce(h.configuration->>'purged', 'false') <> 'true'
        order by h.created_at
        limit 1;

        if v_any_active_hospital_id is not null then
          update public.staff_memberships
          set hospital_id = v_any_active_hospital_id,
              role_code = 'super_admin',
              facility_id = null,
              department_id = null,
              active = true,
              deleted_at = null,
              status = 'Active',
              updated_at = now()
          where user_id = v_member.user_id;
        else
          delete from public.staff_memberships
          where user_id = v_member.user_id;
        end if;
      else
        update public.staff_memberships
        set role_code = 'super_admin',
            active = true,
            deleted_at = null,
            status = 'Active',
            updated_at = now()
        where user_id = v_member.user_id;
      end if;
    else
      if p_preserve_for_restore then
        update public.staff_memberships
        set active = false,
            status = 'Inactive',
            deleted_at = coalesce(deleted_at, now()),
            updated_at = now()
        where user_id = v_member.user_id
          and hospital_id = p_hospital_id;
      else
        delete from public.staff_memberships
        where user_id = v_member.user_id
          and hospital_id = p_hospital_id;
      end if;
    end if;
  end loop;
end;
$$;

revoke all on function private.cleanup_deleted_clinic_access(uuid, boolean) from public, anon, authenticated;

-- 2. Enforce active, non-deleted hospital state in private.has_permission
create or replace function private.has_permission(permission_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.staff_memberships membership
    join public.role_permissions permission
      on permission.role_code = membership.role_code
    left join public.hospitals hospital
      on hospital.id = membership.hospital_id
    where membership.user_id = auth.uid()
      and membership.active
      and permission.permission_code = permission_name
      and (
        membership.role_code = 'super_admin'
        or (
          hospital.id is not null
          and hospital.active = true
          and not (coalesce(hospital.configuration, '{}'::jsonb) ? 'deleted_at')
          and coalesce(hospital.configuration->>'purged', 'false') <> 'true'
        )
      )
  )
$$;

-- 3. Update soft_delete_platform_clinic to delete roles & revoke permissions
create or replace function public.soft_delete_platform_clinic(p_hospital_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_platform_admin() then
    raise exception 'Platform administrator permission is required' using errcode = '42501';
  end if;

  update public.hospitals
  set active = false,
      configuration = coalesce(configuration, '{}'::jsonb) || jsonb_build_object('deleted_at', now()::text)
  where id = p_hospital_id;

  if not found then
    raise exception 'Clinic not found' using errcode = 'P0002';
  end if;

  perform private.cleanup_deleted_clinic_access(p_hospital_id, true);

  update public.hospital_subscriptions
  set status = 'suspended',
      updated_by = auth.uid()
  where hospital_id = p_hospital_id;

  insert into public.audit_events
    (hospital_id, actor_user_id, actor_role, action, entity_type, entity_id)
  select p_hospital_id, id, 'super_admin', 'clinic.soft_deleted', 'hospital', p_hospital_id::text
  from public.profiles where id = auth.uid();
end;
$$;

grant execute on function public.soft_delete_platform_clinic(uuid) to authenticated;

-- 4. Update restore_platform_clinic to rebuild snapshotted roles & memberships if restored
create or replace function public.restore_platform_clinic(p_hospital_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_snapshot jsonb;
  v_role record;
begin
  if not private.is_platform_admin() then
    raise exception 'Platform administrator permission is required' using errcode = '42501';
  end if;

  select coalesce(configuration->'deleted_staff_roles', '[]'::jsonb)
  into v_snapshot
  from public.hospitals
  where id = p_hospital_id;

  if not found then
    raise exception 'Clinic not found' using errcode = 'P0002';
  end if;

  update public.hospitals
  set active = true,
      configuration = coalesce(configuration, '{}'::jsonb) - 'deleted_at' - 'deleted_staff_roles' - 'purged'
  where id = p_hospital_id;

  if jsonb_typeof(v_snapshot) = 'array' then
    for v_role in
      select x.user_id, x.role_code
      from jsonb_to_recordset(v_snapshot) as x(user_id uuid, role_code text)
    loop
      if exists (select 1 from auth.users u where u.id = v_role.user_id)
         and exists (select 1 from public.roles r where r.code = v_role.role_code)
         and v_role.role_code <> 'super_admin' then
        insert into public.staff_roles (user_id, hospital_id, role_code)
        values (v_role.user_id, p_hospital_id, v_role.role_code)
        on conflict do nothing;
      end if;
    end loop;
  end if;

  update public.staff_memberships
  set active = true,
      status = 'Active',
      deleted_at = null,
      updated_at = now()
  where hospital_id = p_hospital_id
    and status = 'Inactive';

  update public.patient_care_teams team
  set active = true
  from public.patients patient
  where team.patient_id = patient.id
    and patient.hospital_id = p_hospital_id
    and team.relationship in ('primary_doctor', 'primary');

  update public.hospital_subscriptions
  set status = 'active',
      updated_by = auth.uid()
  where hospital_id = p_hospital_id;

  insert into public.audit_events
    (hospital_id, actor_user_id, actor_role, action, entity_type, entity_id)
  select p_hospital_id, id, 'super_admin', 'clinic.restored', 'hospital', p_hospital_id::text
  from public.profiles where id = auth.uid();
end;
$$;

grant execute on function public.restore_platform_clinic(uuid) to authenticated;

-- 5. Update permanently_delete_platform_clinic to cleanly purge all roles, invites, and clinical data
create or replace function public.permanently_delete_platform_clinic(p_hospital_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_platform_admin() then
    raise exception 'Platform administrator permission is required' using errcode = '42501';
  end if;

  if not exists (select 1 from public.hospitals where id = p_hospital_id) then
    raise exception 'Clinic not found' using errcode = 'P0002';
  end if;

  perform private.cleanup_deleted_clinic_access(p_hospital_id, false);

  delete from public.lab_results
  where lab_order_id in (
    select id from public.lab_orders where hospital_id = p_hospital_id
  );
  delete from public.lab_orders where hospital_id = p_hospital_id;

  delete from public.prescription_items
  where prescription_id in (
    select id from public.prescriptions where hospital_id = p_hospital_id
  );
  delete from public.prescriptions where hospital_id = p_hospital_id;

  delete from public.documents where hospital_id = p_hospital_id;
  delete from public.encounters where hospital_id = p_hospital_id;
  delete from public.appointments where hospital_id = p_hospital_id;

  delete from public.payments where hospital_id = p_hospital_id;
  delete from public.invoice_items
  where invoice_id in (
    select id from public.invoices where hospital_id = p_hospital_id
  );
  delete from public.invoices where hospital_id = p_hospital_id;

  delete from public.patient_care_teams
  where patient_id in (
    select id from public.patients where hospital_id = p_hospital_id
  );
  update public.patients set merged_into_patient_id = null where hospital_id = p_hospital_id;
  delete from public.patients where hospital_id = p_hospital_id;

  delete from public.notifications where hospital_id = p_hospital_id;
  delete from public.idempotency_keys where hospital_id = p_hospital_id;
  delete from public.audit_events where hospital_id = p_hospital_id;
  delete from public.hospital_subscription_events where hospital_id = p_hospital_id;
  delete from public.hospital_subscriptions where hospital_id = p_hospital_id;
  delete from public.departments where hospital_id = p_hospital_id;
  delete from public.facilities where hospital_id = p_hospital_id;

  delete from public.hospitals where id = p_hospital_id;
end;
$$;

grant execute on function public.permanently_delete_platform_clinic(uuid) to authenticated;

-- 6. Exclude deleted or purged clinics from list_current_staff()
create or replace function public.list_current_staff()
returns table (
  user_id uuid,
  hospital_id uuid,
  role_code text,
  active boolean,
  specialty text,
  shift text,
  display_name text,
  email text,
  phone text,
  status text,
  deleted_at timestamptz,
  employee_number text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    sr.user_id,
    sr.hospital_id,
    sr.role_code,
    membership.active,
    membership.specialty,
    membership.shift,
    profile.display_name,
    profile.email,
    profile.phone,
    case
      when not membership.active or membership.deleted_at is not null then 'Inactive'
      when invited_user.email_confirmed_at is null then 'Invited'
      else 'Active'
    end as status,
    membership.deleted_at,
    membership.employee_number
  from public.staff_roles sr
  join public.hospitals h on h.id = sr.hospital_id
  join public.profiles profile on profile.id = sr.user_id
  left join public.staff_memberships membership on membership.user_id = sr.user_id and membership.hospital_id = sr.hospital_id
  left join auth.users invited_user on invited_user.id = sr.user_id
  where sr.role_code <> 'super_admin'
    and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
    and coalesce(h.configuration->>'purged', 'false') <> 'true'
    and (
      private.is_platform_admin()
      or (
        sr.hospital_id = private.current_hospital_id()
        and private.has_permission('people.read')
      )
    )

  union all

  select
    pa.user_id,
    null::uuid as hospital_id,
    'super_admin'::text as role_code,
    pa.active,
    null::text as specialty,
    null::text as shift,
    profile.display_name,
    profile.email,
    profile.phone,
    case when pa.active then 'Active' else 'Inactive' end as status,
    null::timestamptz as deleted_at,
    null::text as employee_number
  from public.platform_admins pa
  join public.profiles profile on profile.id = pa.user_id
  where private.is_platform_admin()

  union all

  select
    md5(invite.token)::uuid as user_id,
    case when invite.role_code = 'super_admin' then null::uuid else invite.hospital_id end as hospital_id,
    invite.role_code,
    true as active,
    invite.specialty,
    invite.shift,
    invite.full_name as display_name,
    invite.email,
    invite.phone,
    case
      when invite.deleted_at is not null then 'Inactive'
      when invite.expires_at <= now() then 'Expired'
      else 'Invited'
    end as status,
    invite.deleted_at as deleted_at,
    null::text as employee_number
  from public.invite_tokens invite
  left join public.hospitals h on h.id = invite.hospital_id
  where invite.used_at is null
    and (
      invite.role_code = 'super_admin'
      or (
        h.id is not null
        and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
        and coalesce(h.configuration->>'purged', 'false') <> 'true'
      )
    )
    and not exists (
      select 1 from public.invite_tokens newer
      where lower(trim(newer.email)) = lower(trim(invite.email))
        and (newer.hospital_id = invite.hospital_id or (invite.hospital_id is null and newer.hospital_id is null))
        and newer.used_at is null
        and newer.created_at > invite.created_at
    )
    and (
      private.is_platform_admin()
      or (
        invite.hospital_id = private.current_hospital_id()
        and private.has_permission('people.read')
        and (invite.expires_at > now() or invite.expires_at is null)
        and invite.deleted_at is null
      )
    )

  union all

  select
    profile.id as user_id,
    null::uuid as hospital_id,
    'unassigned'::text as role_code,
    true as active,
    null::text as specialty,
    null::text as shift,
    profile.display_name,
    profile.email,
    profile.phone,
    'Active' as status,
    null::timestamptz as deleted_at,
    null::text as employee_number
  from public.profiles profile
  where private.is_platform_admin()
    and not exists (
      select 1 from public.staff_roles sm where sm.user_id = profile.id
    )
    and not exists (
      select 1 from public.platform_admins pa where pa.user_id = profile.id
    );
$$;

grant execute on function public.list_current_staff() to authenticated;

-- 7. Immediately clean up roles, invites, and stale memberships for any clinics already deleted/purged
do $$
declare
  v_hospital record;
begin
  for v_hospital in
    select
      h.id,
      coalesce(h.configuration->>'purged', 'false') = 'true' as is_purged
    from public.hospitals h
    where coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at'
       or coalesce(h.configuration->>'purged', 'false') = 'true'
  loop
    perform private.cleanup_deleted_clinic_access(v_hospital.id, not v_hospital.is_purged);
  end loop;

  delete from public.staff_roles sr
  where sr.hospital_id not in (select id from public.hospitals);
end
$$;

notify pgrst, 'reload schema';
