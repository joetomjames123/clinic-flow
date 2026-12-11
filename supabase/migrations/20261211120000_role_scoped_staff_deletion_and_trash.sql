-- Scope staff soft-delete, restore, and permanent deletion to the targeted (user_id, role_code, hospital_id) assignment,
-- keep remaining roles and auth accounts intact for multi-role users, support unaccepted invite_tokens (md5(token)::uuid),
-- avoid external crypto extension calls during permanent deletion, and fix Trash listing visibility across portals.

-- 1. Track soft-delete state per (user_id, hospital_id, role_code) on staff_roles and per-user on platform_admins
alter table public.staff_roles
  add column if not exists deleted_at timestamptz;

alter table public.platform_admins
  add column if not exists deleted_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

-- Allow Clinical Admins to inspect/update soft-deleted staff_roles in their clinic if needed, while preserving RLS safety
drop policy if exists "Platform admins can manage staff_roles" on public.staff_roles;
create policy "Platform admins can manage staff_roles"
  on public.staff_roles
  for all
  to authenticated
  using (private.is_platform_admin())
  with check (private.is_platform_admin());

-- Backfill existing inactive/deleted single-role staff_memberships onto staff_roles.deleted_at
update public.staff_roles sr
set deleted_at = coalesce(m.deleted_at, m.updated_at, now())
from public.staff_memberships m
where m.user_id = sr.user_id
  and m.hospital_id = sr.hospital_id
  and m.role_code = sr.role_code
  and sr.deleted_at is null
  and (not coalesce(m.active, true) or m.deleted_at is not null)
  and not exists (
    select 1
    from public.staff_roles other_sr
    where other_sr.user_id = sr.user_id
      and other_sr.deleted_at is null
      and (other_sr.hospital_id <> sr.hospital_id or other_sr.role_code <> sr.role_code)
  );

update public.platform_admins
set deleted_at = coalesce(updated_at, now())
where not coalesce(active, true)
  and deleted_at is null;

-- 2. Keep sync_staff_roles trigger from resurrecting soft-deleted roles during deactivation updates
create or replace function public.sync_staff_roles()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role_code <> 'super_admin'
     and coalesce(new.active, true)
     and new.deleted_at is null then
    insert into public.staff_roles (user_id, hospital_id, role_code, deleted_at)
    values (new.user_id, new.hospital_id, new.role_code, null)
    on conflict (user_id, hospital_id, role_code) do update
      set deleted_at = null;
  end if;
  return new;
end;
$$;

-- 3. Ensure activate_invited_user cleanly un-bans previously deleted users and un-deletes re-invited staff_roles
drop function if exists public.activate_invited_user(text, text);
drop function if exists public.activate_invited_user(text, text, text);

create or replace function public.activate_invited_user(
  p_token text,
  p_password text default null,
  p_full_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = 'public', 'extensions', 'private'
as $$
declare
  v_rec record;
  v_user_id uuid;
  v_clean_token text;
  v_hospital_active boolean;
  v_hospital_config jsonb;
  v_existing_user_id uuid;
  v_new_full_name text;
begin
  if p_token is null or trim(p_token) = '' then
    return jsonb_build_object('success', false, 'error', 'Invalid token');
  end if;

  v_clean_token := trim(p_token);

  select * into v_rec
  from public.invite_tokens
  where token = v_clean_token;

  if not found then
    return jsonb_build_object('success', false, 'error', 'Invitation not found or invalid');
  end if;

  if v_rec.used_at is not null then
    return jsonb_build_object('success', false, 'error', 'This invitation has already been used');
  end if;

  if v_rec.deleted_at is not null then
    return jsonb_build_object('success', false, 'error', 'This invitation link has been revoked');
  end if;

  if v_rec.expires_at <= now() then
    return jsonb_build_object('success', false, 'error', 'This invitation link has expired');
  end if;

  if v_rec.hospital_id is not null then
    select active, configuration into v_hospital_active, v_hospital_config
    from public.hospitals
    where id = v_rec.hospital_id;

    if not found or not v_hospital_active or (v_hospital_config is not null and v_hospital_config ? 'deleted_at') then
      return jsonb_build_object('success', false, 'error', 'This clinic invitation is no longer active');
    end if;
  end if;

  select id into v_existing_user_id
  from auth.users
  where lower(email) = lower(trim(v_rec.email));

  if v_existing_user_id is not null then
    v_user_id := v_existing_user_id;

    if p_password is not null then
      if char_length(p_password) < 8 then
        return jsonb_build_object('success', false, 'error', 'Password must be at least 8 characters');
      end if;

      update auth.users
      set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')),
          email_confirmed_at = coalesce(email_confirmed_at, now()),
          raw_app_meta_data = (coalesce(raw_app_meta_data, '{}'::jsonb) - 'banned' - 'deleted' - 'permanently_deleted') || '{"provider":"email","providers":["email"]}'::jsonb,
          raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object('full_name', coalesce(nullif(trim(p_full_name), ''), v_rec.full_name), 'phone', v_rec.phone),
          updated_at = now(),
          banned_until = null
      where id = v_user_id;
    else
      update auth.users
      set email_confirmed_at = coalesce(email_confirmed_at, now()),
          raw_app_meta_data = (coalesce(raw_app_meta_data, '{}'::jsonb) - 'banned' - 'deleted' - 'permanently_deleted') || '{"provider":"email","providers":["email"]}'::jsonb,
          updated_at = now(),
          banned_until = null
      where id = v_user_id;
    end if;
  else
    if p_password is null or char_length(p_password) < 8 then
      return jsonb_build_object('success', false, 'error', 'Password must be at least 8 characters');
    end if;

    v_user_id := gen_random_uuid();
    insert into auth.users (
      id, instance_id, aud, role, email,
      encrypted_password, email_confirmed_at,
      raw_app_meta_data, raw_user_meta_data,
      created_at, updated_at,
      confirmation_token, recovery_token, email_change_token_new, email_change
    ) values (
      v_user_id,
      '00000000-0000-0000-0000-000000000000',
      'authenticated',
      'authenticated',
      lower(trim(v_rec.email)),
      extensions.crypt(p_password, extensions.gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('full_name', coalesce(nullif(trim(p_full_name), ''), v_rec.full_name), 'phone', v_rec.phone),
      now(), now(),
      '', '', '', ''
    );
  end if;

  v_new_full_name := coalesce(nullif(trim(p_full_name), ''), v_rec.full_name);
  if v_new_full_name is null or v_new_full_name = '' then
    v_new_full_name := split_part(v_rec.email, '@', 1);
  end if;

  insert into public.profiles (id, display_name, email, phone)
  values (v_user_id, v_new_full_name, lower(trim(v_rec.email)), v_rec.phone)
  on conflict (id) do update set
    display_name = coalesce(nullif(trim(p_full_name), ''), excluded.display_name),
    email = excluded.email,
    phone = coalesce(excluded.phone, public.profiles.phone);

  if v_rec.hospital_id is not null and v_rec.role_code <> 'super_admin' then
    insert into public.staff_memberships (
      user_id, hospital_id, facility_id, department_id,
      role_code, active, specialty, shift, gender, qualification,
      medical_registration_number, experience_years, consultation_fee,
      working_hours, administrative_notes, status
    ) values (
      v_user_id, v_rec.hospital_id, v_rec.facility_id, v_rec.department_id,
      v_rec.role_code, true, nullif(trim(v_rec.specialty), ''), nullif(trim(v_rec.shift), ''),
      nullif(trim(v_rec.gender), ''), nullif(trim(v_rec.qualification), ''),
      nullif(trim(v_rec.medical_registration_number), ''), v_rec.experience_years, v_rec.consultation_fee,
      v_rec.working_hours, v_rec.administrative_notes, 'Active'
    )
    on conflict (user_id) do update set
      hospital_id = excluded.hospital_id,
      facility_id = case when excluded.hospital_id != public.staff_memberships.hospital_id then excluded.facility_id else coalesce(excluded.facility_id, public.staff_memberships.facility_id) end,
      department_id = case when excluded.hospital_id != public.staff_memberships.hospital_id then excluded.department_id else coalesce(excluded.department_id, public.staff_memberships.department_id) end,
      role_code = excluded.role_code,
      active = true,
      status = 'Active',
      deleted_at = null,
      specialty = coalesce(nullif(trim(excluded.specialty), ''), public.staff_memberships.specialty),
      shift = coalesce(nullif(trim(excluded.shift), ''), public.staff_memberships.shift),
      gender = coalesce(nullif(trim(excluded.gender), ''), public.staff_memberships.gender),
      qualification = coalesce(nullif(trim(excluded.qualification), ''), public.staff_memberships.qualification),
      medical_registration_number = coalesce(nullif(trim(excluded.medical_registration_number), ''), public.staff_memberships.medical_registration_number),
      experience_years = coalesce(excluded.experience_years, public.staff_memberships.experience_years),
      consultation_fee = coalesce(excluded.consultation_fee, public.staff_memberships.consultation_fee),
      working_hours = coalesce(excluded.working_hours, public.staff_memberships.working_hours),
      administrative_notes = coalesce(excluded.administrative_notes, public.staff_memberships.administrative_notes),
      updated_at = now();

    insert into public.staff_roles (user_id, hospital_id, role_code, deleted_at)
    values (v_user_id, v_rec.hospital_id, v_rec.role_code, null)
    on conflict (user_id, hospital_id, role_code) do update
      set deleted_at = null;
  end if;

  if v_rec.role_code = 'super_admin' then
    insert into public.platform_admins (user_id, active, deleted_at)
    values (v_user_id, true, null)
    on conflict (user_id) do update set active = true, deleted_at = null, updated_at = now();
  end if;

  update public.invite_tokens
  set used_at = now()
  where token = v_clean_token;

  if v_rec.hospital_id is not null then
    insert into public.audit_events (
      hospital_id, actor_user_id, actor_role, action, entity_type, entity_id
    ) values (
      v_rec.hospital_id, v_user_id, v_rec.role_code, 'staff.activated', 'staff_membership', v_user_id::text
    );
  end if;

  return jsonb_build_object(
    'success', true,
    'userId', v_user_id,
    'user_id', v_user_id,
    'email', lower(trim(v_rec.email)),
    'roleCode', v_rec.role_code,
    'role', coalesce(v_rec.role_code, 'platform_admin'),
    'hospitalId', v_rec.hospital_id,
    'message', 'Account activated successfully'
  );
exception when others then
  return jsonb_build_object('success', false, 'error', sqlerrm);
end;
$$;

grant execute on function public.activate_invited_user(text, text, text) to anon, authenticated, service_role;

-- 4. Update list_visible_clinics, list_active_doctors_with_counts, active_doctor_assignment, and switch_active_role to respect staff_roles.deleted_at
create or replace function public.list_visible_clinics()
returns table (
  id uuid, short_id text, name text, city text, doctors bigint, receptionists bigint, clinical_admins bigint, patients bigint,
  plan text, price numeric, status text, expires date, access text, is_current boolean,
  configuration jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  select h.id, h.short_id, h.name, coalesce(h.configuration->>'city', 'Not set'),
    (
      select count(distinct sr.user_id)
      from public.staff_roles sr
      left join public.staff_memberships m on m.user_id = sr.user_id
      left join auth.users u on u.id = sr.user_id
      where sr.hospital_id = h.id
        and sr.role_code = 'doctor'
        and sr.deleted_at is null
        and (m.user_id is null or m.hospital_id <> sr.hospital_id or (coalesce(m.active, true) and m.deleted_at is null))
        and (u.banned_until is null or u.banned_until <= now())
        and coalesce(u.raw_app_meta_data->>'banned', 'false') <> 'true'
        and u.email_confirmed_at is not null
    ),
    (
      select count(distinct sr.user_id)
      from public.staff_roles sr
      left join public.staff_memberships m on m.user_id = sr.user_id
      left join auth.users u on u.id = sr.user_id
      where sr.hospital_id = h.id
        and sr.role_code = 'receptionist'
        and sr.deleted_at is null
        and (m.user_id is null or m.hospital_id <> sr.hospital_id or (coalesce(m.active, true) and m.deleted_at is null))
        and (u.banned_until is null or u.banned_until <= now())
        and coalesce(u.raw_app_meta_data->>'banned', 'false') <> 'true'
        and u.email_confirmed_at is not null
    ),
    (
      select count(distinct sr.user_id)
      from public.staff_roles sr
      left join public.staff_memberships m on m.user_id = sr.user_id
      left join auth.users u on u.id = sr.user_id
      where sr.hospital_id = h.id
        and sr.role_code = 'clinic_admin'
        and sr.deleted_at is null
        and (m.user_id is null or m.hospital_id <> sr.hospital_id or (coalesce(m.active, true) and m.deleted_at is null))
        and (u.banned_until is null or u.banned_until <= now())
        and coalesce(u.raw_app_meta_data->>'banned', 'false') <> 'true'
        and u.email_confirmed_at is not null
    ),
    (select count(*) from public.patients p where p.hospital_id = h.id),
    coalesce(s.plan_name, 'ClinicFlow'), coalesce(s.price, 499),
    case
      when not h.active or s.status = 'suspended' then 'Suspended'
      when s.expires_at < now() then 'Expired'
      when s.expires_at <= now() + interval '15 days' then 'Expiring'
      else 'Active'
    end,
    s.expires_at::date,
    case when h.active then 'Allowed' else 'Suspended' end,
    h.id = private.current_hospital_id(), h.configuration
  from public.hospitals h
  left join public.hospital_subscriptions s on s.hospital_id = h.id
  where private.is_platform_admin()
     or h.id = private.current_hospital_id()
  order by h.name;
$$;

revoke all on function public.list_visible_clinics() from public, anon;
grant execute on function public.list_visible_clinics() to authenticated;

create or replace function public.list_active_doctors_with_counts()
returns table (
  user_id uuid,
  display_name text,
  specialty text,
  email text,
  phone text,
  gender text,
  qualification text,
  medical_registration_number text,
  experience_years integer,
  consultation_fee numeric,
  working_hours text,
  administrative_notes text,
  avatar_path text,
  status text,
  patient_count bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    sr.user_id,
    profile.display_name,
    membership.specialty,
    case when private.has_permission('people.read') or private.is_platform_admin() then profile.email end,
    case when private.has_permission('people.read') or private.is_platform_admin() then profile.phone end,
    case when private.has_permission('people.read') or private.is_platform_admin() then membership.gender end,
    case when private.has_permission('people.read') or private.is_platform_admin() then membership.qualification end,
    case when private.has_permission('people.read') or private.is_platform_admin() then membership.medical_registration_number end,
    case when private.has_permission('people.read') or private.is_platform_admin() then membership.experience_years end,
    membership.consultation_fee,
    membership.working_hours,
    case when private.has_permission('people.read') or private.is_platform_admin() then membership.administrative_notes end,
    case when private.has_permission('people.read') or private.is_platform_admin() then profile.avatar_path end,
    case
      when invited_user.email_confirmed_at is null then 'Invited'
      else 'Active'
    end,
    case
      when private.has_permission('people.read') or private.is_platform_admin()
        then count(team.patient_id) filter (where team.active)
      else 0
    end
  from public.staff_roles sr
  join public.staff_memberships membership on membership.user_id = sr.user_id
  join public.profiles profile on profile.id = sr.user_id
  left join auth.users invited_user on invited_user.id = sr.user_id
  left join public.patient_care_teams team on team.staff_user_id = sr.user_id
  where (
    private.is_platform_admin()
    or (
      sr.hospital_id = private.current_hospital_id()
      and private.has_permission('appointments.read')
    )
  )
    and sr.role_code = 'doctor'
    and sr.deleted_at is null
    and membership.active
    and membership.deleted_at is null
  group by sr.user_id, profile.id, invited_user.id, membership.specialty, membership.gender, membership.qualification, membership.medical_registration_number, membership.experience_years, membership.consultation_fee, membership.working_hours, membership.administrative_notes
  order by profile.display_name;
$$;

revoke all on function public.list_active_doctors_with_counts() from public, anon;
grant execute on function public.list_active_doctors_with_counts() to authenticated;

create or replace function private.active_doctor_assignment(target_doctor_user_id uuid)
returns table (
  assignment_facility_id uuid,
  assignment_department_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    coalesce(m.facility_id, fallback_facility.id),
    m.department_id
  from public.staff_roles sr
  join public.staff_memberships m on m.user_id = sr.user_id
  left join lateral (
    select f.id
    from public.facilities f
    where f.hospital_id = private.current_hospital_id()
      and f.active
    order by f.created_at
    limit 1
  ) fallback_facility on true
  where private.has_permission('appointments.write')
    and sr.user_id = target_doctor_user_id
    and sr.hospital_id = private.current_hospital_id()
    and sr.role_code = 'doctor'
    and sr.deleted_at is null
    and m.active
    and m.deleted_at is null
$$;

create or replace function public.switch_active_role(p_role_code text, p_hospital_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_has_role boolean;
  v_is_banned boolean;
  v_clinic_active boolean;
  v_old_hospital_id uuid;
  v_employee_number text;
begin
  if v_uid is null then
    return jsonb_build_object('success', false, 'error', 'Authentication required.');
  end if;

  select exists(
    select 1
    from auth.users u
    where u.id = v_uid
      and (
        (u.banned_until is not null and u.banned_until > now())
        or coalesce(u.raw_app_meta_data->>'banned', 'false') = 'true'
      )
  ) into v_is_banned;

  if v_is_banned then
    return jsonb_build_object('success', false, 'error', 'The user is banned');
  end if;

  if p_role_code = 'super_admin' then
    select exists(
      select 1
      from public.platform_admins
      where user_id = v_uid
        and active = true
        and deleted_at is null
    ) into v_has_role;

    if not v_has_role then
      return jsonb_build_object('success', false, 'error', 'You do not have permission to switch to this role.');
    end if;

    update public.staff_memberships
    set role_code = 'super_admin',
        active = true,
        deleted_at = null,
        status = 'Active',
        updated_at = now()
    where user_id = v_uid;

    return jsonb_build_object('success', true, 'role_code', 'super_admin', 'hospital_id', null);
  end if;

  if p_hospital_id is null then
    return jsonb_build_object('success', false, 'error', 'A target clinic is required for this role.');
  end if;

  select exists(
    select 1
    from public.hospitals h
    where h.id = p_hospital_id
      and h.active = true
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
  ) into v_clinic_active;

  if not v_clinic_active then
    return jsonb_build_object('success', false, 'error', 'This clinic is inactive or has been deleted.');
  end if;

  select exists(
    select 1
    from public.staff_roles
    where user_id = v_uid
      and role_code = p_role_code
      and hospital_id = p_hospital_id
      and deleted_at is null
  ) into v_has_role;

  if not v_has_role then
    return jsonb_build_object('success', false, 'error', 'You do not have permission to switch to this role.');
  end if;

  select m.hospital_id, m.employee_number
  into v_old_hospital_id, v_employee_number
  from public.staff_memberships m
  where m.user_id = v_uid
  for update;

  if found then
    if v_old_hospital_id is distinct from p_hospital_id then
      update public.staff_memberships
      set role_code = p_role_code,
          hospital_id = p_hospital_id,
          facility_id = null,
          department_id = null,
          employee_number = private.next_staff_employee_number(p_hospital_id, p_role_code, v_uid),
          active = true,
          deleted_at = null,
          status = 'Active',
          updated_at = now()
      where user_id = v_uid;
    else
      if v_employee_number is null
         or btrim(v_employee_number) = ''
         or exists (
           select 1
           from public.staff_memberships m2
           where m2.hospital_id = p_hospital_id
             and m2.employee_number = v_employee_number
             and m2.user_id <> v_uid
         ) then
        v_employee_number := private.next_staff_employee_number(p_hospital_id, p_role_code, v_uid);
      end if;

      update public.staff_memberships
      set role_code = p_role_code,
          employee_number = v_employee_number,
          active = true,
          deleted_at = null,
          status = 'Active',
          updated_at = now()
      where user_id = v_uid;
    end if;
  else
    insert into public.staff_memberships (user_id, role_code, hospital_id, employee_number, active, status)
    values (
      v_uid,
      p_role_code,
      p_hospital_id,
      private.next_staff_employee_number(p_hospital_id, p_role_code, v_uid),
      true,
      'Active'
    );
  end if;

  return jsonb_build_object('success', true, 'role_code', p_role_code, 'hospital_id', p_hospital_id);
end;
$$;

revoke all on function public.switch_active_role(text, uuid) from public, anon;
grant execute on function public.switch_active_role(text, uuid) to authenticated;

-- 5. Preserve individual role soft-deletes when deleting/restoring a clinic & unban restored clinic-only staff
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
  v_fallback_hospital_id uuid;
  v_has_other_clinical_refs boolean;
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
        and sr.role_code <> 'super_admin'
        and sr.deleted_at is null;

      if coalesce(jsonb_array_length(v_roles), 0) > 0 then
        update public.hospitals
        set configuration = coalesce(configuration, '{}'::jsonb) || jsonb_build_object('deleted_staff_roles', v_roles)
        where id = p_hospital_id;
      end if;
    end if;
  end if;

  delete from public.staff_roles
  where hospital_id = p_hospital_id;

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

  update public.patient_care_teams team
  set active = false
  from public.patients patient
  where team.patient_id = patient.id
    and patient.hospital_id = p_hospital_id
    and team.active;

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
      and sr.deleted_at is null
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
        and pa.deleted_at is null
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
          employee_number = private.next_staff_employee_number(v_next_hospital_id, v_next_role_code, v_member.user_id),
          active = true,
          deleted_at = null,
          status = 'Active',
          updated_at = now()
      where user_id = v_member.user_id;
    elsif v_is_platform_admin then
      if not p_preserve_for_restore then
        select h.id
        into v_fallback_hospital_id
        from public.hospitals h
        where h.id <> p_hospital_id
          and coalesce(h.configuration->>'purged', 'false') <> 'true'
        order by h.active desc, h.created_at
        limit 1;

        if v_fallback_hospital_id is not null then
          update public.staff_memberships
          set hospital_id = v_fallback_hospital_id,
              role_code = 'super_admin',
              facility_id = null,
              department_id = null,
              employee_number = private.next_staff_employee_number(v_fallback_hospital_id, 'super_admin', v_member.user_id),
              active = true,
              deleted_at = null,
              status = 'Active',
              updated_at = now()
          where user_id = v_member.user_id;
        else
          delete from public.staff_memberships
          where user_id = v_member.user_id
            and hospital_id = p_hospital_id;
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
        v_has_other_clinical_refs :=
          exists (select 1 from public.appointments a where a.doctor_user_id = v_member.user_id and a.hospital_id <> p_hospital_id)
          or exists (select 1 from public.encounters e where e.clinician_user_id = v_member.user_id and e.hospital_id <> p_hospital_id)
          or exists (select 1 from public.prescriptions p where p.prescriber_user_id = v_member.user_id and p.hospital_id <> p_hospital_id)
          or exists (select 1 from public.lab_orders lo where lo.ordered_by = v_member.user_id and lo.hospital_id <> p_hospital_id)
          or exists (
            select 1
            from public.lab_results lr
            join public.lab_orders lo on lo.id = lr.lab_order_id
            where (lr.recorded_by = v_member.user_id or lr.verified_by = v_member.user_id)
              and lo.hospital_id <> p_hospital_id
          );

        if v_has_other_clinical_refs then
          select coalesce(
            (select a.hospital_id from public.appointments a where a.doctor_user_id = v_member.user_id and a.hospital_id <> p_hospital_id limit 1),
            (select e.hospital_id from public.encounters e where e.clinician_user_id = v_member.user_id and e.hospital_id <> p_hospital_id limit 1),
            (select p.hospital_id from public.prescriptions p where p.prescriber_user_id = v_member.user_id and p.hospital_id <> p_hospital_id limit 1),
            (select lo.hospital_id from public.lab_orders lo where lo.ordered_by = v_member.user_id and lo.hospital_id <> p_hospital_id limit 1),
            (select h.id from public.hospitals h where h.id <> p_hospital_id order by h.active desc, h.created_at limit 1)
          ) into v_fallback_hospital_id;

          if v_fallback_hospital_id is not null then
            update public.staff_memberships
            set hospital_id = v_fallback_hospital_id,
                facility_id = null,
                department_id = null,
                employee_number = private.next_staff_employee_number(v_fallback_hospital_id, v_member.role_code, v_member.user_id),
                active = false,
                status = 'Inactive',
                deleted_at = coalesce(deleted_at, now()),
                updated_at = now()
            where user_id = v_member.user_id;
          end if;
        else
          delete from public.staff_memberships
          where user_id = v_member.user_id
            and hospital_id = p_hospital_id;
        end if;
      end if;
    end if;
  end loop;
end;
$$;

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
        insert into public.staff_roles (user_id, hospital_id, role_code, deleted_at)
        values (v_role.user_id, p_hospital_id, v_role.role_code, null)
        on conflict (user_id, hospital_id, role_code) do update
          set deleted_at = null;

        update auth.users
        set banned_until = null,
            raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'banned' - 'deleted',
            updated_at = now()
        where id = v_role.user_id
          and coalesce(raw_app_meta_data->>'permanently_deleted', 'false') <> 'true';
      end if;
    end loop;
  end if;

  update public.staff_memberships m
  set active = true,
      status = 'Active',
      deleted_at = null,
      updated_at = now()
  where m.hospital_id = p_hospital_id
    and m.status = 'Inactive'
    and exists (
      select 1 from public.staff_roles sr
      where sr.user_id = m.user_id
        and sr.hospital_id = p_hospital_id
        and sr.deleted_at is null
    );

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

-- 6. Update list_current_staff() so soft-deleted roles & soft-deleted invites show accurately in Trash without poisoning sibling roles
drop function if exists public.list_current_staff();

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
    (
      sr.deleted_at is null
      and not (
        membership.user_id is not null
        and (not coalesce(membership.active, true) or membership.deleted_at is not null)
        and (
          (membership.hospital_id = sr.hospital_id and membership.role_code = sr.role_code)
          or not exists (
            select 1 from public.staff_roles sr2
            where sr2.user_id = sr.user_id
              and sr2.deleted_at is null
              and (sr2.hospital_id <> sr.hospital_id or sr2.role_code <> sr.role_code)
          )
        )
      )
    ) as active,
    case when membership.hospital_id = sr.hospital_id then membership.specialty else null end as specialty,
    case when membership.hospital_id = sr.hospital_id then membership.shift else null end as shift,
    profile.display_name,
    profile.email,
    profile.phone,
    case
      when sr.deleted_at is not null
        or (
          membership.user_id is not null
          and (not coalesce(membership.active, true) or membership.deleted_at is not null)
          and (
            (membership.hospital_id = sr.hospital_id and membership.role_code = sr.role_code)
            or not exists (
              select 1 from public.staff_roles sr2
              where sr2.user_id = sr.user_id
                and sr2.deleted_at is null
                and (sr2.hospital_id <> sr.hospital_id or sr2.role_code <> sr.role_code)
            )
          )
        )
        then 'Inactive'
      when invited_user.email_confirmed_at is null then 'Invited'
      else 'Active'
    end as status,
    coalesce(
      sr.deleted_at,
      case
        when membership.user_id is not null
          and (not coalesce(membership.active, true) or membership.deleted_at is not null)
          and (
            (membership.hospital_id = sr.hospital_id and membership.role_code = sr.role_code)
            or not exists (
              select 1 from public.staff_roles sr2
              where sr2.user_id = sr.user_id
                and sr2.deleted_at is null
                and (sr2.hospital_id <> sr.hospital_id or sr2.role_code <> sr.role_code)
            )
          )
        then coalesce(membership.deleted_at, membership.updated_at, now())
        else null::timestamptz
      end
    ) as deleted_at,
    case when membership.hospital_id = sr.hospital_id then membership.employee_number else null end as employee_number
  from public.staff_roles sr
  join public.hospitals h on h.id = sr.hospital_id
  join public.profiles profile on profile.id = sr.user_id
  left join public.staff_memberships membership on membership.user_id = sr.user_id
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
    (pa.active and pa.deleted_at is null) as active,
    null::text as specialty,
    null::text as shift,
    profile.display_name,
    profile.email,
    profile.phone,
    case when pa.active and pa.deleted_at is null then 'Active' else 'Inactive' end as status,
    case
      when pa.active and pa.deleted_at is null then null::timestamptz
      else coalesce(pa.deleted_at, pa.updated_at, now())
    end as deleted_at,
    null::text as employee_number
  from public.platform_admins pa
  join public.profiles profile on profile.id = pa.user_id
  where private.is_platform_admin()

  union all

  select
    md5(invite.token)::uuid as user_id,
    case when invite.role_code = 'super_admin' then null::uuid else invite.hospital_id end as hospital_id,
    invite.role_code,
    (invite.deleted_at is null) as active,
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
        and (
          (invite.deleted_at is null and (invite.expires_at > now() or invite.expires_at is null))
          or (invite.deleted_at is not null and private.has_permission('people.manage'))
        )
      )
    )

  union all

  select
    profile.id as user_id,
    null::uuid as hospital_id,
    'unassigned'::text as role_code,
    (
      (auth_u.id is null or ((auth_u.banned_until is null or auth_u.banned_until <= now()) and coalesce(auth_u.raw_app_meta_data->>'banned', 'false') <> 'true'))
      and not exists (
        select 1 from public.staff_memberships m
        where m.user_id = profile.id
          and (not coalesce(m.active, true) or m.deleted_at is not null)
      )
    ) as active,
    null::text as specialty,
    null::text as shift,
    profile.display_name,
    profile.email,
    profile.phone,
    case
      when (
        (auth_u.id is not null and ((auth_u.banned_until is not null and auth_u.banned_until > now()) or coalesce(auth_u.raw_app_meta_data->>'banned', 'false') = 'true'))
        or exists (
          select 1 from public.staff_memberships m
          where m.user_id = profile.id
            and (not coalesce(m.active, true) or m.deleted_at is not null)
        )
      ) then 'Inactive'
      else 'Active'
    end as status,
    case
      when (
        (auth_u.id is not null and ((auth_u.banned_until is not null and auth_u.banned_until > now()) or coalesce(auth_u.raw_app_meta_data->>'banned', 'false') = 'true'))
        or exists (
          select 1 from public.staff_memberships m
          where m.user_id = profile.id
            and (not coalesce(m.active, true) or m.deleted_at is not null)
        )
      ) then coalesce(
        (select max(m.deleted_at) from public.staff_memberships m where m.user_id = profile.id),
        auth_u.updated_at,
        now()
      )
      else null::timestamptz
    end as deleted_at,
    null::text as employee_number
  from public.profiles profile
  left join auth.users auth_u on auth_u.id = profile.id
  where private.is_platform_admin()
    and not exists (
      select 1 from public.staff_roles sm where sm.user_id = profile.id
    )
    and not exists (
      select 1 from public.platform_admins pa where pa.user_id = profile.id
    )
    and coalesce(auth_u.raw_app_meta_data->>'permanently_deleted', 'false') <> 'true';
$$;

grant execute on function public.list_current_staff() to authenticated;

-- 7. Role-scoped soft delete, restore, and permanent delete RPCs (drop 1-arg overloads to keep PostgREST unambiguous)
drop function if exists public.soft_delete_staff_member(uuid);
drop function if exists public.soft_delete_staff_member(uuid, text, uuid);

create or replace function public.soft_delete_staff_member(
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
  v_auth_hospital_id uuid;
  v_membership_hospital_id uuid;
  v_membership_role_code text;
  v_membership_active boolean;
  v_actor_role text := 'clinic_admin';
  v_next_hospital_id uuid;
  v_next_role_code text;
  v_still_super_admin boolean := false;
begin
  select lower(trim(email)) into v_email
  from public.profiles
  where id = p_user_id;

  select it.id, lower(trim(it.email)), it.role_code, it.hospital_id
  into v_invite_id, v_invite_email, v_invite_role_code, v_invite_hospital_id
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

  select m.hospital_id, m.role_code, coalesce(m.active, true)
  into v_membership_hospital_id, v_membership_role_code, v_membership_active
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

  -- Pending unaccepted invite token only (md5(token)::uuid): never touch existing auth.users or other roles
  if not v_is_real_user or v_invite_id is not null then
    update public.invite_tokens
    set expires_at = now() - interval '1 second',
        deleted_at = now()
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
        v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.soft_deleted', 'invite_token', p_user_id::text
      );
    end if;
    return;
  end if;

  -- Real user role soft-delete
  if v_role_code = 'super_admin' then
    update public.platform_admins
    set active = false,
        deleted_at = now(),
        updated_at = now()
    where user_id = p_user_id;

    if v_email is not null then
      update public.invite_tokens
      set expires_at = now() - interval '1 second',
          deleted_at = now()
      where lower(trim(email)) = v_email
        and role_code = 'super_admin'
        and hospital_id is null
        and used_at is null;
    end if;
  elsif v_role_code is not null then
    update public.staff_roles
    set deleted_at = now()
    where user_id = p_user_id
      and role_code = v_role_code
      and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);

    if v_role_code = 'doctor' then
      update public.patient_care_teams pct
      set active = false
      from public.patients pat
      where pct.staff_user_id = p_user_id
        and pct.patient_id = pat.id
        and (v_target_hospital_id is null or pat.hospital_id = v_target_hospital_id)
        and pct.active;
    end if;

    if v_email is not null then
      update public.invite_tokens
      set expires_at = now() - interval '1 second',
          deleted_at = now()
      where lower(trim(email)) = v_email
        and role_code = v_role_code
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id)
        and used_at is null;
    end if;
  else
    -- Legacy whole-user soft delete when no specific role scope was provided
    update public.staff_roles
    set deleted_at = now()
    where user_id = p_user_id
      and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);

    if v_target_hospital_id is null then
      update public.platform_admins
      set active = false,
          deleted_at = now(),
          updated_at = now()
      where user_id = p_user_id;
    end if;

    update public.patient_care_teams pct
    set active = false
    from public.patients pat
    where pct.staff_user_id = p_user_id
      and pct.patient_id = pat.id
      and (v_target_hospital_id is null or pat.hospital_id = v_target_hospital_id);

    if v_email is not null then
      update public.invite_tokens
      set expires_at = now() - interval '1 second',
          deleted_at = now()
      where lower(trim(email)) = v_email
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id)
        and used_at is null;
    end if;
  end if;

  -- Check if user still holds any other active role in any active clinic or platform_admins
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

  if v_next_hospital_id is not null or v_still_super_admin then
    -- User still has active access elsewhere: reassign active session if needed and DO NOT ban auth.users
    if v_membership_role_code is null
       or not coalesce(v_membership_active, true)
       or v_role_code is null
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
      elsif v_still_super_admin then
        update public.staff_memberships
        set role_code = 'super_admin',
            active = true,
            status = 'Active',
            deleted_at = null,
            updated_at = now()
        where user_id = p_user_id;
      end if;
    end if;
  else
    -- No active roles remain: deactivate membership and ban login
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
  end if;

  if v_auth_hospital_id is not null and exists (select 1 from public.hospitals h where h.id = v_auth_hospital_id) then
    insert into public.audit_events (
      hospital_id, actor_user_id, actor_role, action, entity_type, entity_id
    ) values (
      v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.soft_deleted', 'staff_membership', p_user_id::text
    );
  end if;
end;
$$;

grant execute on function public.soft_delete_staff_member(uuid, text, uuid) to authenticated, service_role;

drop function if exists public.restore_staff_member(uuid);
drop function if exists public.restore_staff_member(uuid, text, uuid);

create or replace function public.restore_staff_member(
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
  v_auth_hospital_id uuid;
  v_membership_hospital_id uuid;
  v_membership_active boolean;
  v_membership_deleted_at timestamptz;
  v_actor_role text := 'clinic_admin';
  v_clinic_in_trash boolean := false;
  v_restore_role_code text;
  v_restore_hospital_id uuid;
begin
  select lower(trim(email)) into v_email
  from public.profiles
  where id = p_user_id;

  select it.id, lower(trim(it.email)), it.role_code, it.hospital_id
  into v_invite_id, v_invite_email, v_invite_role_code, v_invite_hospital_id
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

  select m.hospital_id, m.active, m.deleted_at
  into v_membership_hospital_id, v_membership_active, v_membership_deleted_at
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

  if coalesce(v_target_hospital_id, v_invite_hospital_id) is not null then
    select exists(
      select 1
      from public.hospitals h
      where h.id = coalesce(v_target_hospital_id, v_invite_hospital_id)
        and (
          (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
          or coalesce(h.configuration->>'purged', 'false') = 'true'
        )
    ) into v_clinic_in_trash;

    if v_clinic_in_trash then
      raise exception 'Clinic is currently in Trash. Restore the clinic first.' using errcode = '22023';
    end if;
  end if;

  -- Pending unaccepted invite token only: clear deleted_at and grant a fresh 24-hour expiration window
  if not v_is_real_user or v_invite_id is not null then
    update public.invite_tokens
    set deleted_at = null,
        expires_at = now() + interval '24 hours'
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
        v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.restored', 'invite_token', p_user_id::text
      );
    end if;
    return;
  end if;

  -- Real user role restoration
  if v_role_code = 'super_admin' then
    update public.platform_admins
    set active = true,
        deleted_at = null,
        updated_at = now()
    where user_id = p_user_id;

    if v_email is not null then
      update public.invite_tokens
      set deleted_at = null,
          expires_at = now() + interval '24 hours'
      where lower(trim(email)) = v_email
        and role_code = 'super_admin'
        and hospital_id is null
        and used_at is null
        and deleted_at is not null;
    end if;
  elsif v_role_code is not null then
    update public.staff_roles
    set deleted_at = null
    where user_id = p_user_id
      and role_code = v_role_code
      and (v_target_hospital_id is null or hospital_id = v_target_hospital_id);

    if v_email is not null then
      update public.invite_tokens
      set deleted_at = null,
          expires_at = now() + interval '24 hours'
      where lower(trim(email)) = v_email
        and role_code = v_role_code
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id)
        and used_at is null
        and deleted_at is not null;
    end if;
  else
    update public.staff_roles sr
    set deleted_at = null
    from public.hospitals h
    where sr.hospital_id = h.id
      and sr.user_id = p_user_id
      and (v_target_hospital_id is null or sr.hospital_id = v_target_hospital_id)
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
      and coalesce(h.configuration->>'purged', 'false') <> 'true';

    if v_target_hospital_id is null then
      update public.platform_admins
      set active = true,
          deleted_at = null,
          updated_at = now()
      where user_id = p_user_id;
    end if;

    if v_email is not null then
      update public.invite_tokens
      set deleted_at = null,
          expires_at = now() + interval '24 hours'
      where lower(trim(email)) = v_email
        and (v_target_hospital_id is null or hospital_id = v_target_hospital_id)
        and used_at is null
        and deleted_at is not null;
    end if;
  end if;

  -- Reactivate membership if missing or currently inactive/deleted
  if v_membership_hospital_id is null or not coalesce(v_membership_active, false) or v_membership_deleted_at is not null then
    select sr.hospital_id, sr.role_code
    into v_restore_hospital_id, v_restore_role_code
    from public.staff_roles sr
    join public.hospitals h on h.id = sr.hospital_id
    where sr.user_id = p_user_id
      and sr.deleted_at is null
      and sr.role_code <> 'super_admin'
      and h.active = true
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
      and coalesce(h.configuration->>'purged', 'false') <> 'true'
    order by
      case when v_target_hospital_id is not null and sr.hospital_id = v_target_hospital_id and (v_role_code is null or sr.role_code = v_role_code) then 0 else 1 end,
      sr.created_at
    limit 1;

    if v_restore_hospital_id is not null then
      update public.staff_memberships m
      set hospital_id = v_restore_hospital_id,
          role_code = v_restore_role_code,
          facility_id = null,
          department_id = null,
          employee_number = case
            when m.hospital_id is distinct from v_restore_hospital_id
              or m.employee_number is null
              or btrim(m.employee_number) = ''
              or exists (
                select 1 from public.staff_memberships m2
                where m2.hospital_id = v_restore_hospital_id
                  and m2.employee_number = m.employee_number
                  and m2.user_id <> p_user_id
              )
              then private.next_staff_employee_number(v_restore_hospital_id, v_restore_role_code, p_user_id)
            else m.employee_number
          end,
          active = true,
          status = 'Active',
          deleted_at = null,
          updated_at = now()
      where m.user_id = p_user_id;

      if not found then
        insert into public.staff_memberships (user_id, hospital_id, role_code, employee_number, active, status)
        values (
          p_user_id,
          v_restore_hospital_id,
          v_restore_role_code,
          private.next_staff_employee_number(v_restore_hospital_id, v_restore_role_code, p_user_id),
          true,
          'Active'
        );
      end if;
    elsif exists (select 1 from public.platform_admins pa where pa.user_id = p_user_id and pa.active = true and pa.deleted_at is null)
       or v_role_code = 'unassigned' then
      update public.staff_memberships
      set role_code = case when v_role_code = 'unassigned' then role_code else 'super_admin' end,
          active = true,
          status = 'Active',
          deleted_at = null,
          updated_at = now()
      where user_id = p_user_id;
    end if;
  end if;

  update auth.users
  set banned_until = null,
      raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'banned' - 'deleted' - 'permanently_deleted',
      updated_at = now()
  where id = p_user_id;

  if v_auth_hospital_id is not null and exists (select 1 from public.hospitals h where h.id = v_auth_hospital_id) then
    insert into public.audit_events (
      hospital_id, actor_user_id, actor_role, action, entity_type, entity_id
    ) values (
      v_auth_hospital_id, auth.uid(), v_actor_role, 'staff.restored', 'staff_membership', p_user_id::text
    );
  end if;
end;
$$;

grant execute on function public.restore_staff_member(uuid, text, uuid) to authenticated, service_role;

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
  v_auth_hospital_id uuid;
  v_membership_hospital_id uuid;
  v_membership_role_code text;
  v_actor_role text := 'clinic_admin';
  v_next_hospital_id uuid;
  v_next_role_code text;
  v_still_super_admin boolean := false;
  v_has_any_remaining_role boolean := false;
begin
  select lower(trim(email)) into v_email
  from public.profiles
  where id = p_user_id;

  select it.id, lower(trim(it.email)), it.role_code, it.hospital_id
  into v_invite_id, v_invite_email, v_invite_role_code, v_invite_hospital_id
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

  -- Unaccepted invite token only: delete matching token rows without harming any existing user account
  if not v_is_real_user or v_invite_id is not null then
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

  -- Remove the targeted role or all roles when unscoped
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
    -- Other active roles exist: preserve auth.users and keep staff_memberships pointing at an active role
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
    -- Only soft-deleted roles remain in Trash: keep account soft-banned without scrambling password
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
    -- No roles remain anywhere: permanently ban, scramble password using core md5/gen_random_uuid, and purge membership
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
