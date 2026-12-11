-- Fix clinical workflow operations (appointment booking, lab result recording, prescription signing),
-- active doctor facility scoping across multi-clinic roles, and hospital membership consistency.

-- 1. Ensure every active non-deleted hospital has at least one active facility
update public.facilities f
set active = true
where exists (
  select 1
  from public.hospitals h
  where h.id = f.hospital_id
    and h.active = true
    and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
    and coalesce(h.configuration->>'purged', 'false') <> 'true'
)
and not exists (
  select 1
  from public.facilities f2
  where f2.hospital_id = f.hospital_id
    and f2.active = true
)
and f.id = (
  select f3.id
  from public.facilities f3
  where f3.hospital_id = f.hospital_id
  order by f3.created_at
  limit 1
);

insert into public.facilities (hospital_id, code, name, active)
select
  h.id,
  'MAIN_' || upper(substr(replace(h.id::text, '-', ''), 1, 6)),
  coalesce(nullif(btrim(h.name), ''), 'Clinic') || ' Main Facility',
  true
from public.hospitals h
where h.active = true
  and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
  and coalesce(h.configuration->>'purged', 'false') <> 'true'
  and not exists (
    select 1 from public.facilities f where f.hospital_id = h.id
  );

-- 2. Repair any staff_memberships row that is missing, inactive, or stuck on a deleted hospital
-- while the user still holds an active non-deleted staff_roles assignment in an active hospital.
do $$
declare
  v_user record;
  v_target_hospital_id uuid;
  v_target_role_code text;
begin
  for v_user in
    select distinct sr.user_id
    from public.staff_roles sr
    join public.hospitals h on h.id = sr.hospital_id
    left join public.staff_memberships m on m.user_id = sr.user_id
    left join public.hospitals mh on mh.id = m.hospital_id
    where sr.deleted_at is null
      and sr.role_code <> 'super_admin'
      and h.active = true
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
      and coalesce(h.configuration->>'purged', 'false') <> 'true'
      and (
        m.user_id is null
        or not coalesce(m.active, true)
        or m.deleted_at is not null
        or mh.id is null
        or not coalesce(mh.active, true)
        or (coalesce(mh.configuration, '{}'::jsonb) ? 'deleted_at')
        or coalesce(mh.configuration->>'purged', 'false') = 'true'
      )
  loop
    select sr.hospital_id, sr.role_code
    into v_target_hospital_id, v_target_role_code
    from public.staff_roles sr
    join public.hospitals h on h.id = sr.hospital_id
    where sr.user_id = v_user.user_id
      and sr.deleted_at is null
      and sr.role_code <> 'super_admin'
      and h.active = true
      and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
      and coalesce(h.configuration->>'purged', 'false') <> 'true'
    order by sr.created_at
    limit 1;

    if v_target_hospital_id is not null then
      insert into public.staff_memberships (
        user_id, hospital_id, role_code, employee_number, active, status
      )
      values (
        v_user.user_id,
        v_target_hospital_id,
        v_target_role_code,
        private.next_staff_employee_number(v_target_hospital_id, v_target_role_code, v_user.user_id),
        true,
        'Active'
      )
      on conflict (user_id) do update set
        hospital_id = excluded.hospital_id,
        role_code = case
          when public.staff_memberships.role_code = 'super_admin'
               and exists (
                 select 1 from public.platform_admins pa
                 where pa.user_id = v_user.user_id and pa.active = true and pa.deleted_at is null
               )
            then 'super_admin'
          else excluded.role_code
        end,
        facility_id = null,
        department_id = null,
        employee_number = excluded.employee_number,
        active = true,
        deleted_at = null,
        status = 'Active',
        updated_at = now();
    end if;
  end loop;
end
$$;

-- 3. Ensure required clinical permissions are present on every clinical role
insert into public.role_permissions (role_code, permission_code) values
  ('clinic_admin', 'patients.read'),
  ('clinic_admin', 'patients.write'),
  ('clinic_admin', 'appointments.read'),
  ('clinic_admin', 'appointments.write'),
  ('clinic_admin', 'encounters.read'),
  ('clinic_admin', 'prescriptions.read'),
  ('clinic_admin', 'labs.read'),
  ('clinic_admin', 'labs.write'),
  ('doctor', 'patients.read'),
  ('doctor', 'patients.write'),
  ('doctor', 'appointments.read'),
  ('doctor', 'appointments.write'),
  ('doctor', 'encounters.read'),
  ('doctor', 'encounters.write'),
  ('doctor', 'prescriptions.read'),
  ('doctor', 'prescriptions.write'),
  ('doctor', 'labs.read'),
  ('doctor', 'labs.write'),
  ('doctor', 'billing.read'),
  ('doctor', 'billing.write'),
  ('doctor', 'documents.read'),
  ('receptionist', 'patients.read'),
  ('receptionist', 'patients.write'),
  ('receptionist', 'appointments.read'),
  ('receptionist', 'appointments.write'),
  ('receptionist', 'prescriptions.read'),
  ('receptionist', 'labs.read'),
  ('receptionist', 'labs.write')
on conflict do nothing;

-- 4. Ensure 2-column FKs referencing staff_memberships(user_id, hospital_id) on clinical tables are replaced
-- with trigger enforcement so cross-clinic users and multi-clinic doctor scheduling never violate composite FKs.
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
      and m.deleted_at is null
  ) and not exists (
    select 1
    from public.staff_roles sr
    where sr.user_id = v_staff_user_id
      and sr.hospital_id = new.hospital_id
      and sr.deleted_at is null
  ) and not (
    TG_ARGV[0] = 'uploaded_by'
    and exists (
      select 1
      from public.platform_admins pa
      where pa.user_id = v_staff_user_id
        and pa.active = true
        and pa.deleted_at is null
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

-- 5. Keep clinic-wide patient visibility aligned across appointments, prescriptions, and lab results
create or replace function private.can_access_patient(target_patient_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    private.has_permission('patients.read')
    and exists (
      select 1
      from public.patients p
      where p.id = target_patient_id
        and p.hospital_id = private.current_hospital_id()
    )
$$;

grant execute on function private.can_access_patient(uuid) to authenticated;

-- 6. Fix active_doctor_assignment to scope facility_id/department_id strictly to current_hospital_id()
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
      case
        when m.hospital_id = private.current_hospital_id()
             and exists (
               select 1
               from public.facilities mf
               where mf.id = m.facility_id
                 and mf.hospital_id = private.current_hospital_id()
                 and mf.active
             )
          then m.facility_id
        else null
      end,
      fallback_facility.id
    ),
    case
      when m.hospital_id = private.current_hospital_id()
           and exists (
             select 1
             from public.departments md
             where md.id = m.department_id
               and md.hospital_id = private.current_hospital_id()
               and md.active
           )
        then m.department_id
      else null
    end
  from public.staff_roles sr
  left join public.staff_memberships m on m.user_id = sr.user_id
  left join auth.users u on u.id = sr.user_id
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
    and (
      u.id is null
      or (
        (u.banned_until is null or u.banned_until <= now())
        and coalesce(u.raw_app_meta_data->>'banned', 'false') <> 'true'
      )
    )
    and (
      m.user_id is null
      or m.hospital_id <> sr.hospital_id
      or (coalesce(m.active, true) and m.deleted_at is null)
    )
  limit 1
$$;

revoke all on function private.active_doctor_assignment(uuid) from public, anon;
grant execute on function private.active_doctor_assignment(uuid) to authenticated;

-- 7. Scope list_active_doctors_with_counts() to current_hospital_id() when operating inside a clinic portal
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
        then count(distinct case when team.active and pat.id is not null then team.patient_id end)
      else 0
    end
  from public.staff_roles sr
  join public.hospitals h on h.id = sr.hospital_id
  join public.profiles profile on profile.id = sr.user_id
  left join public.staff_memberships membership on membership.user_id = sr.user_id
  left join auth.users invited_user on invited_user.id = sr.user_id
  left join public.patient_care_teams team on team.staff_user_id = sr.user_id
  left join public.patients pat on pat.id = team.patient_id and pat.hospital_id = sr.hospital_id
  where h.active = true
    and not (coalesce(h.configuration, '{}'::jsonb) ? 'deleted_at')
    and coalesce(h.configuration->>'purged', 'false') <> 'true'
    and (
      (
        private.is_platform_admin()
        and coalesce(private.current_role_code(), 'super_admin') = 'super_admin'
      )
      or (
        sr.hospital_id = private.current_hospital_id()
        and private.has_permission('appointments.read')
      )
    )
    and sr.role_code = 'doctor'
    and sr.deleted_at is null
    and (
      invited_user.id is null
      or (
        (invited_user.banned_until is null or invited_user.banned_until <= now())
        and coalesce(invited_user.raw_app_meta_data->>'banned', 'false') <> 'true'
      )
    )
    and (
      membership.user_id is null
      or membership.hospital_id <> sr.hospital_id
      or (coalesce(membership.active, true) and membership.deleted_at is null)
    )
  group by
    sr.user_id,
    profile.id,
    invited_user.id,
    membership.specialty,
    membership.gender,
    membership.qualification,
    membership.medical_registration_number,
    membership.experience_years,
    membership.consultation_fee,
    membership.working_hours,
    membership.administrative_notes
  order by profile.display_name;
$$;

revoke all on function public.list_active_doctors_with_counts() from public, anon;
grant execute on function public.list_active_doctors_with_counts() to authenticated;

-- 8. Ensure clinical command helpers & transactional RPCs are present with explicit schema qualification
create or replace function private.claim_command(
  command_key text,
  command_name text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  hospital uuid := private.current_hospital_id();
  prior_response jsonb;
begin
  if auth.uid() is null or hospital is null then
    raise exception 'An active hospital membership is required'
      using errcode = '42501';
  end if;
  if char_length(command_key) not between 16 and 200 then
    raise exception 'Invalid idempotency key' using errcode = '22023';
  end if;

  insert into public.idempotency_keys (
    hospital_id,
    actor_user_id,
    key,
    command,
    expires_at
  )
  values (
    hospital,
    auth.uid(),
    command_key,
    command_name,
    now() + interval '24 hours'
  )
  on conflict (hospital_id, actor_user_id, key) do nothing;

  if not found then
    select response_body
    into prior_response
    from public.idempotency_keys
    where hospital_id = hospital
      and actor_user_id = auth.uid()
      and key = command_key
      and command = command_name;

    if prior_response is null then
      raise exception 'Idempotency key is already used by another command'
        using errcode = '23505';
    end if;
  end if;

  return prior_response;
end;
$$;

create or replace function private.finish_command(
  command_key text,
  response jsonb
)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.idempotency_keys
  set response_code = 200,
      response_body = response
  where hospital_id = private.current_hospital_id()
    and actor_user_id = auth.uid()
    and key = command_key
$$;

revoke all on function private.claim_command(text, text) from public, anon;
revoke all on function private.finish_command(text, jsonb) from public, anon;
grant execute on function private.claim_command(text, text) to authenticated;
grant execute on function private.finish_command(text, jsonb) to authenticated;

create or replace function public.book_appointment(
  p_patient_id uuid,
  p_doctor_user_id uuid,
  p_starts_at timestamptz,
  p_duration_minutes integer,
  p_reason text,
  p_administrative_notes text,
  p_idempotency_key text
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  prior jsonb;
  hospital uuid := private.current_hospital_id();
  facility uuid;
  department uuid;
  appointment_id uuid;
begin
  prior := private.claim_command(p_idempotency_key, 'book-appointment');
  if prior is not null then
    return (prior ->> 'id')::uuid;
  end if;

  if p_starts_at < now() - interval '5 minutes'
    or p_duration_minutes not between 5 and 480
    or nullif(trim(p_reason), '') is null
  then
    raise exception 'Invalid appointment time, duration, or reason'
      using errcode = '22023';
  end if;

  select assignment_facility_id, assignment_department_id
  into facility, department
  from private.active_doctor_assignment(p_doctor_user_id);

  if facility is null then
    raise exception 'The doctor has no active hospital facility'
      using errcode = '23503';
  end if;

  insert into public.appointments (
    hospital_id,
    facility_id,
    department_id,
    patient_id,
    doctor_user_id,
    starts_at,
    ends_at,
    reason,
    administrative_notes,
    created_by
  )
  values (
    hospital,
    facility,
    department,
    p_patient_id,
    p_doctor_user_id,
    p_starts_at,
    p_starts_at + make_interval(mins => p_duration_minutes),
    trim(p_reason),
    nullif(trim(p_administrative_notes), ''),
    auth.uid()
  )
  returning id into appointment_id;

  perform private.finish_command(
    p_idempotency_key,
    jsonb_build_object('id', appointment_id)
  );
  return appointment_id;
end;
$$;

revoke all on function public.book_appointment(uuid, uuid, timestamptz, integer, text, text, text) from public, anon;
grant execute on function public.book_appointment(uuid, uuid, timestamptz, integer, text, text, text) to authenticated;

create or replace function public.sign_prescription(
  p_patient_id uuid,
  p_diagnosis text,
  p_clinical_notes text,
  p_follow_up_at timestamptz,
  p_medicines jsonb,
  p_idempotency_key text
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  prior jsonb;
  hospital uuid := private.current_hospital_id();
  encounter_id uuid;
  prescription_id uuid;
  inserted_items integer;
begin
  prior := private.claim_command(p_idempotency_key, 'sign-prescription');
  if prior is not null then
    return (prior ->> 'id')::uuid;
  end if;

  if nullif(trim(p_diagnosis), '') is null
    or jsonb_typeof(p_medicines) <> 'array'
    or jsonb_array_length(p_medicines) = 0
  then
    raise exception 'Diagnosis and at least one medicine are required'
      using errcode = '22023';
  end if;

  insert into public.encounters (
    hospital_id,
    patient_id,
    clinician_user_id,
    status,
    clinical_notes,
    diagnoses,
    completed_at
  )
  values (
    hospital,
    p_patient_id,
    auth.uid(),
    'completed',
    nullif(trim(p_clinical_notes), ''),
    array[trim(p_diagnosis)],
    now()
  )
  returning id into encounter_id;

  insert into public.prescriptions (
    hospital_id,
    encounter_id,
    patient_id,
    prescriber_user_id,
    status,
    instructions,
    follow_up_at
  )
  values (
    hospital,
    encounter_id,
    p_patient_id,
    auth.uid(),
    'draft',
    nullif(trim(p_clinical_notes), ''),
    p_follow_up_at
  )
  returning id into prescription_id;

  insert into public.prescription_items (
    prescription_id,
    medicine_name,
    dosage,
    frequency,
    duration,
    instructions
  )
  select
    prescription_id,
    trim(item ->> 'name'),
    trim(item ->> 'dosage'),
    trim(item ->> 'frequency'),
    trim(item ->> 'duration'),
    nullif(trim(item ->> 'instructions'), '')
  from jsonb_array_elements(p_medicines) item
  where nullif(trim(item ->> 'name'), '') is not null
    and nullif(trim(item ->> 'dosage'), '') is not null
    and nullif(trim(item ->> 'frequency'), '') is not null
    and nullif(trim(item ->> 'duration'), '') is not null;

  get diagnostics inserted_items = row_count;
  if inserted_items <> jsonb_array_length(p_medicines) then
    raise exception 'Every medicine requires name, dosage, frequency, and duration'
      using errcode = '22023';
  end if;

  update public.prescriptions
  set status = 'signed',
      signed_at = now()
  where id = prescription_id;

  perform private.finish_command(
    p_idempotency_key,
    jsonb_build_object('id', prescription_id)
  );
  return prescription_id;
end;
$$;

revoke all on function public.sign_prescription(uuid, text, text, timestamptz, jsonb, text) from public, anon;
grant execute on function public.sign_prescription(uuid, text, text, timestamptz, jsonb, text) to authenticated;

create or replace function public.record_lab_result(
  p_patient_id uuid,
  p_test_name text,
  p_result jsonb,
  p_interpretation text,
  p_idempotency_key text
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  prior jsonb;
  hospital uuid := private.current_hospital_id();
  order_id uuid;
  result_id uuid;
begin
  prior := private.claim_command(p_idempotency_key, 'record-lab-result');
  if prior is not null then
    return (prior ->> 'id')::uuid;
  end if;

  if nullif(trim(p_test_name), '') is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'Test name and structured result are required'
      using errcode = '22023';
  end if;

  insert into public.lab_orders (
    hospital_id,
    patient_id,
    ordered_by,
    test_code,
    test_name,
    status,
    completed_at
  )
  values (
    hospital,
    p_patient_id,
    auth.uid(),
    'MANUAL',
    trim(p_test_name),
    'completed',
    now()
  )
  returning id into order_id;

  insert into public.lab_results (
    lab_order_id,
    result,
    interpretation,
    status,
    recorded_by,
    verified_by,
    verified_at
  )
  values (
    order_id,
    p_result,
    nullif(trim(p_interpretation), ''),
    'final',
    auth.uid(),
    auth.uid(),
    now()
  )
  returning id into result_id;

  perform private.finish_command(
    p_idempotency_key,
    jsonb_build_object('id', result_id)
  );
  return result_id;
end;
$$;

revoke all on function public.record_lab_result(uuid, text, jsonb, text, text) from public, anon;
grant execute on function public.record_lab_result(uuid, text, jsonb, text, text) to authenticated;

notify pgrst, 'reload schema';
