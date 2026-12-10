-- Fix `function gen_random_bytes(integer) does not exist` in invite token generation
-- and close unauthenticated/privilege-escalation gaps in `public.create_staff_invite_token`.

-- 1. Schema-resilient invite token generator with empty search_path
create or replace function private.generate_invite_token()
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_token text;
begin
  if to_regprocedure('extensions.gen_random_bytes(integer)') is not null then
    v_token := encode(extensions.gen_random_bytes(32), 'hex');
  elsif to_regprocedure('public.gen_random_bytes(integer)') is not null then
    v_token := encode(public.gen_random_bytes(32), 'hex');
  else
    v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  end if;

  return v_token;
end;
$$;

revoke all on function private.generate_invite_token() from public, anon, authenticated;

-- 2. Harden create_staff_invite_token with caller authorization, active-clinic validation,
-- safe token generation, and super_admin (null hospital_id) support.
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

  -- Invalidate existing unused invite tokens for this email and clinic
  update public.invite_tokens
  set expires_at = now() - interval '1 second'
  where lower(email) = trim(lower(p_email))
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

notify pgrst, 'reload schema';
