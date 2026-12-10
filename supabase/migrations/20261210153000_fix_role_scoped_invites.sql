-- Scope unused invite invalidation and listing dedup by role_code so inviting
-- a Clinical Admin alongside another role at the same clinic never hides or
-- invalidates the Clinical Admin invitation.

create or replace function public.create_staff_invite_token(
  p_email text,
  p_full_name text,
  p_phone text default '',
  p_role_code text default 'clinic_admin',
  p_hospital_id uuid default null,
  p_facility_id uuid default null,
  p_specialty text default null,
  p_shift text default null,
  p_gender text default null,
  p_qualification text default null,
  p_medical_registration_number text default null,
  p_experience_years integer default null,
  p_consultation_fee numeric default null,
  p_working_hours text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_is_platform_admin boolean := false;
  v_actor_hospital_id uuid;
  v_actor_role text;
  v_hospital_id uuid;
  v_facility_id uuid;
  v_token text;
  v_hospital_name text;
  v_hospital_email text;
  v_hospital_phone text;
  v_hospital_address text;
  v_config jsonb;
  v_hospital_active boolean;
begin
  if v_uid is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  v_is_platform_admin := private.is_platform_admin();

  if p_email is null or trim(p_email) = '' or p_full_name is null or trim(p_full_name) = '' then
    raise exception 'Email and full name are required' using errcode = '22023';
  end if;

  if p_role_code not in ('clinic_admin', 'doctor', 'receptionist', 'super_admin') then
    raise exception 'Invalid role code' using errcode = '22023';
  end if;

  if v_is_platform_admin then
    if p_role_code = 'super_admin' then
      v_hospital_id := null;
    else
      v_hospital_id := coalesce(p_hospital_id, private.current_hospital_id());
      if v_hospital_id is null then
        raise exception 'A clinic workspace is required for this role' using errcode = '22023';
      end if;
    end if;
  else
    if not private.has_permission('people.manage') then
      raise exception 'Insufficient permissions to invite staff members' using errcode = '42501';
    end if;

    v_actor_hospital_id := private.current_hospital_id();
    v_actor_role := private.current_role_code();

    if v_actor_hospital_id is null then
      raise exception 'Active hospital membership required' using errcode = '42501';
    end if;

    if p_hospital_id is not null and p_hospital_id <> v_actor_hospital_id then
      raise exception 'Platform administrator permission is required' using errcode = '42501';
    end if;

    v_hospital_id := v_actor_hospital_id;
    perform public.assert_staff_role_assignment(v_actor_role, p_role_code);
  end if;

  if v_hospital_id is not null then
    select name, configuration, active
    into v_hospital_name, v_config, v_hospital_active
    from public.hospitals
    where id = v_hospital_id;

    if not found
       or not coalesce(v_hospital_active, false)
       or (coalesce(v_config, '{}'::jsonb) ? 'deleted_at')
       or coalesce(v_config->>'purged', 'false') = 'true' then
      raise exception 'Target clinic is inactive or deleted' using errcode = '22023';
    end if;

    if v_config is not null then
      v_hospital_email := v_config->>'email';
      v_hospital_phone := v_config->>'phone';
      v_hospital_address := v_config->>'address';
    end if;

    v_facility_id := p_facility_id;
    if v_facility_id is not null then
      if not exists (
        select 1
        from public.facilities f
        where f.id = v_facility_id
          and f.hospital_id = v_hospital_id
      ) then
        raise exception 'Invalid facility for target clinic' using errcode = '22023';
      end if;
    else
      select id into v_facility_id
      from public.facilities
      where hospital_id = v_hospital_id
      order by created_at
      limit 1;

      if v_facility_id is not null then
        update public.facilities set active = true where id = v_facility_id and not active;
      else
        insert into public.facilities (hospital_id, code, name, active)
        values (
          v_hospital_id,
          'MAIN_' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)),
          coalesce(v_hospital_name, 'Clinic') || ' Main Facility',
          true
        )
        returning id into v_facility_id;
      end if;
    end if;
  else
    v_facility_id := null;
  end if;

  v_token := private.generate_invite_token();

  -- Invalidate existing unused invite tokens for the same email, role, and clinic
  update public.invite_tokens
  set expires_at = now() - interval '1 second'
  where lower(email) = trim(lower(p_email))
    and role_code = p_role_code
    and used_at is null
    and (hospital_id = v_hospital_id or (v_hospital_id is null and hospital_id is null));

  insert into public.invite_tokens (
    email, full_name, phone, role_code, hospital_id, facility_id,
    token, expires_at, clinic_name, clinic_email, clinic_phone, clinic_address,
    specialty, shift, gender, qualification, medical_registration_number,
    experience_years, consultation_fee, working_hours, administrative_notes
  ) values (
    trim(lower(p_email)), trim(p_full_name), coalesce(p_phone, ''), p_role_code,
    v_hospital_id, v_facility_id, v_token, now() + interval '24 hours',
    v_hospital_name, v_hospital_email, v_hospital_phone, v_hospital_address,
    p_specialty, p_shift, p_gender, p_qualification, p_medical_registration_number,
    p_experience_years, p_consultation_fee, p_working_hours, p_notes
  );

  return jsonb_build_object(
    'token', v_token,
    'facilityId', v_facility_id,
    'expiresAt', (now() + interval '24 hours')
  );
end;
$$;

revoke all on function public.create_staff_invite_token(
  text, text, text, text, uuid, uuid, text, text, text, text, text, integer, numeric, text, text
) from public, anon;

grant execute on function public.create_staff_invite_token(
  text, text, text, text, uuid, uuid, text, text, text, text, text, integer, numeric, text, text
) to authenticated, service_role;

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
        and newer.role_code = invite.role_code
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

notify pgrst, 'reload schema';
