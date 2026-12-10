-- Harden role switching and staff_memberships cross-clinic updates against
-- unique constraint, foreign key, overload, and inactive-target failures.

-- 1. Drop legacy single-argument switch_active_role overload
drop function if exists public.switch_active_role(text);

-- 2. Serialized, collision-free employee number generator scoped to target clinic
create or replace function private.next_staff_employee_number(
  p_hospital_id uuid,
  p_role_code text,
  p_exclude_user_id uuid default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_clinic_code text;
  v_prefix text;
  v_full_prefix text;
  v_last_number bigint;
  v_next_number bigint;
  v_candidate text;
begin
  if p_hospital_id is null then
    return null;
  end if;

  perform pg_advisory_xact_lock(hashtext('staff_emp_num:' || p_hospital_id::text));

  select coalesce(nullif(btrim(h.short_id), ''), 'CL-100')
  into v_clinic_code
  from public.hospitals h
  where h.id = p_hospital_id;

  v_clinic_code := coalesce(v_clinic_code, 'CL-100');

  v_prefix := case p_role_code
    when 'super_admin' then 'SA'
    when 'clinic_admin' then 'CA'
    when 'doctor' then 'DR'
    when 'receptionist' then 'RC'
    else 'ST'
  end;

  v_full_prefix := v_clinic_code || '-' || v_prefix || '-';

  select coalesce(
    max(
      case
        when starts_with(m.employee_number, v_full_prefix)
             and substring(m.employee_number from char_length(v_full_prefix) + 1) ~ '^[0-9]{1,9}$'
          then substring(m.employee_number from char_length(v_full_prefix) + 1)::bigint
        when starts_with(m.employee_number, v_prefix || '-')
             and substring(m.employee_number from char_length(v_prefix || '-') + 1) ~ '^[0-9]{1,9}$'
          then substring(m.employee_number from char_length(v_prefix || '-') + 1)::bigint
        else null
      end
    ),
    100
  )
  into v_last_number
  from public.staff_memberships m
  where m.hospital_id = p_hospital_id
    and (p_exclude_user_id is null or m.user_id <> p_exclude_user_id);

  v_next_number := greatest(coalesce(v_last_number, 100), 100) + 1;
  v_candidate := v_full_prefix || v_next_number::text;

  while exists (
    select 1
    from public.staff_memberships m
    where m.hospital_id = p_hospital_id
      and m.employee_number = v_candidate
      and (p_exclude_user_id is null or m.user_id <> p_exclude_user_id)
  ) loop
    v_next_number := v_next_number + 1;
    v_candidate := v_full_prefix || v_next_number::text;
  end loop;

  return v_candidate;
end;
$$;

revoke all on function private.next_staff_employee_number(uuid, text, uuid) from public, anon, authenticated;

-- 3. Guard staff_memberships inserts and clinic-switching updates at trigger level
create or replace function public.auto_generate_staff_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if TG_OP = 'UPDATE' and new.hospital_id is distinct from old.hospital_id then
    -- Clear facility/department from the previous clinic if they do not belong to the target clinic
    if new.facility_id is not null and not exists (
      select 1
      from public.facilities f
      where f.id = new.facility_id
        and f.hospital_id = new.hospital_id
    ) then
      new.facility_id := null;
    end if;

    if new.department_id is not null and not exists (
      select 1
      from public.departments d
      where d.id = new.department_id
        and d.hospital_id = new.hospital_id
    ) then
      new.department_id := null;
    end if;

    -- Regenerate employee_number for the target clinic unless explicitly changed to a valid one
    if new.employee_number is not distinct from old.employee_number then
      new.employee_number := null;
    end if;

    -- Prevent carrying a conflicting medical_registration_number across clinics
    if new.medical_registration_number is not null
       and new.medical_registration_number is not distinct from old.medical_registration_number
       and exists (
         select 1
         from public.staff_memberships m
         where m.hospital_id = new.hospital_id
           and m.user_id <> new.user_id
           and lower(m.medical_registration_number) = lower(new.medical_registration_number)
       ) then
      new.medical_registration_number := null;
    end if;
  end if;

  if new.employee_number is null or btrim(new.employee_number) = '' then
    new.employee_number := private.next_staff_employee_number(
      new.hospital_id,
      new.role_code,
      new.user_id
    );
  elsif (TG_OP = 'INSERT' or (TG_OP = 'UPDATE' and new.hospital_id is distinct from old.hospital_id))
    and exists (
      select 1
      from public.staff_memberships m
      where m.hospital_id = new.hospital_id
        and m.employee_number = new.employee_number
        and m.user_id <> new.user_id
    ) then
    new.employee_number := private.next_staff_employee_number(
      new.hospital_id,
      new.role_code,
      new.user_id
    );
  end if;

  return new;
end;
$$;

drop trigger if exists trigger_auto_generate_staff_id on public.staff_memberships;
create trigger trigger_auto_generate_staff_id
before insert or update on public.staff_memberships
for each row
execute function public.auto_generate_staff_id();

-- 4. Replace rigid 2-column FKs referencing staff_memberships(user_id, hospital_id)
-- so historical clinical records do not block switching active clinic on staff_memberships,
-- while still enforcing hospital-scoped staff authorization via triggers at write time.
do $$
declare
  v_fk record;
begin
  for v_fk in
    select c.conrelid::regclass as table_name, c.conname
    from pg_constraint c
    where c.contype = 'f'
      and c.confrelid = 'public.staff_memberships'::regclass
      and array_length(c.conkey, 1) = 2
  loop
    execute format('alter table %s drop constraint if exists %I', v_fk.table_name, v_fk.conname);
  end loop;
end
$$;

create or replace function private.enforce_staff_hospital_membership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_staff_user_id uuid;
  v_old_staff_user_id uuid;
begin
  v_staff_user_id := case TG_ARGV[0]
    when 'doctor_user_id' then new.doctor_user_id
    when 'clinician_user_id' then new.clinician_user_id
    when 'prescriber_user_id' then new.prescriber_user_id
    when 'ordered_by' then new.ordered_by
    when 'uploaded_by' then new.uploaded_by
    else null
  end;

  if v_staff_user_id is null then
    return new;
  end if;

  if TG_OP = 'UPDATE' then
    v_old_staff_user_id := case TG_ARGV[0]
      when 'doctor_user_id' then old.doctor_user_id
      when 'clinician_user_id' then old.clinician_user_id
      when 'prescriber_user_id' then old.prescriber_user_id
      when 'ordered_by' then old.ordered_by
      when 'uploaded_by' then old.uploaded_by
      else null
    end;

    if v_staff_user_id = v_old_staff_user_id and new.hospital_id = old.hospital_id then
      return new;
    end if;
  end if;

  if not exists (
    select 1
    from public.staff_memberships m
    where m.user_id = v_staff_user_id
      and m.hospital_id = new.hospital_id
  ) and not exists (
    select 1
    from public.staff_roles sr
    where sr.user_id = v_staff_user_id
      and sr.hospital_id = new.hospital_id
  ) and not (
    TG_ARGV[0] = 'uploaded_by'
    and exists (
      select 1
      from public.platform_admins pa
      where pa.user_id = v_staff_user_id
        and pa.active = true
    )
  ) then
    raise exception 'Staff member % is not assigned to hospital %', v_staff_user_id, new.hospital_id
      using errcode = '23503';
  end if;

  return new;
end;
$$;

revoke all on function private.enforce_staff_hospital_membership() from public, anon, authenticated;

drop trigger if exists trg_appointments_staff_hospital on public.appointments;
create trigger trg_appointments_staff_hospital
before insert or update on public.appointments
for each row
execute function private.enforce_staff_hospital_membership('doctor_user_id');

drop trigger if exists trg_encounters_staff_hospital on public.encounters;
create trigger trg_encounters_staff_hospital
before insert or update on public.encounters
for each row
execute function private.enforce_staff_hospital_membership('clinician_user_id');

drop trigger if exists trg_prescriptions_staff_hospital on public.prescriptions;
create trigger trg_prescriptions_staff_hospital
before insert or update on public.prescriptions
for each row
execute function private.enforce_staff_hospital_membership('prescriber_user_id');

drop trigger if exists trg_lab_orders_staff_hospital on public.lab_orders;
create trigger trg_lab_orders_staff_hospital
before insert or update on public.lab_orders
for each row
execute function private.enforce_staff_hospital_membership('ordered_by');

drop trigger if exists trg_documents_staff_hospital on public.documents;
create trigger trg_documents_staff_hospital
before insert or update on public.documents
for each row
execute function private.enforce_staff_hospital_membership('uploaded_by');

-- 5. Avoid returning another clinic's facility/department when booking for multi-clinic doctors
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
    coalesce(
      case when m.hospital_id = private.current_hospital_id() then m.facility_id else null end,
      fallback_facility.id
    ),
    case when m.hospital_id = private.current_hospital_id() then m.department_id else null end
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
    and m.active
    and m.deleted_at is null
$$;

-- 6. Harden switch_active_role against banned users, deleted clinics, and constraint errors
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
    ) into v_has_role;

    if not v_has_role then
      return jsonb_build_object('success', false, 'error', 'You do not have permission to switch to this role.');
    end if;

    -- Keep existing hospital_id on staff_memberships to satisfy its NOT NULL constraint
    -- without touching clinic-scoped staff_roles or colliding employee_numbers.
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

notify pgrst, 'reload schema';
