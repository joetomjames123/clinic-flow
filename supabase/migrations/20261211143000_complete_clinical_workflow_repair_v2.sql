-- Complete, self-contained v2 repair for all clinical workflow operations & schema drift.
-- Run this once in Supabase SQL Editor: repairs all missing clinical table columns,
-- polymorphic trigger field bugs (42703), stale public/private helper functions (42883),
-- optional prescription medicines, PostgREST relationships (PGRST200), duplicate RPC overloads (PGRST202),
-- and reloads PostgREST's schema cache.

create schema if not exists private;
grant usage on schema private to authenticated;

-- 1. Ensure all required tables and columns exist idempotently across clinical tables
alter table public.hospitals
  add column if not exists short_id text,
  add column if not exists active boolean not null default true,
  add column if not exists configuration jsonb not null default '{}'::jsonb;

alter table public.staff_roles
  add column if not exists deleted_at timestamptz;

alter table public.platform_admins
  add column if not exists active boolean not null default true,
  add column if not exists deleted_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

alter table public.staff_memberships
  add column if not exists employee_number text,
  add column if not exists specialty text,
  add column if not exists shift text,
  add column if not exists gender text,
  add column if not exists qualification text,
  add column if not exists medical_registration_number text,
  add column if not exists experience_years integer,
  add column if not exists consultation_fee numeric(12,2),
  add column if not exists working_hours text,
  add column if not exists administrative_notes text,
  add column if not exists status text default 'Active',
  add column if not exists deleted_at timestamptz default null;

alter table public.patients
  add column if not exists whatsapp_phone text,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.patient_care_teams
  add column if not exists relationship text not null default 'care_team',
  add column if not exists active boolean not null default true,
  add column if not exists assigned_at timestamptz not null default now(),
  add column if not exists assigned_by uuid;

alter table public.appointments
  add column if not exists administrative_notes text,
  add column if not exists cancellation_reason text,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.encounters
  add column if not exists clinical_notes text,
  add column if not exists diagnoses text[] not null default '{}',
  add column if not exists completed_at timestamptz,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.prescriptions
  add column if not exists instructions text,
  add column if not exists follow_up_at timestamptz,
  add column if not exists signed_at timestamptz,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.prescription_items
  add column if not exists instructions text;

alter table public.lab_orders
  add column if not exists clinical_notes text,
  add column if not exists ordered_at timestamptz not null default now(),
  add column if not exists completed_at timestamptz,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.lab_results
  add column if not exists interpretation text,
  add column if not exists recorded_by uuid,
  add column if not exists verified_by uuid,
  add column if not exists recorded_at timestamptz not null default now(),
  add column if not exists verified_at timestamptz,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

alter table public.invoice_items
  add column if not exists category text not null default 'Other',
  add column if not exists position integer not null default 1;

alter table public.audit_events
  add column if not exists actor_role text,
  add column if not exists entity_id text,
  add column if not exists metadata jsonb not null default '{}'::jsonb,
  add column if not exists occurred_at timestamptz not null default now();

create table if not exists public.idempotency_keys (
  hospital_id uuid not null references public.hospitals(id) on delete cascade,
  actor_user_id uuid not null references public.profiles(id) on delete cascade,
  key text not null check (char_length(key) between 16 and 200),
  command text not null,
  response_code integer,
  response_body jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (hospital_id, actor_user_id, key),
  check (expires_at > created_at)
);

-- 2. Re-create core private helpers cleanly with explicit schema qualification
create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function private.bump_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  new.version = old.version + 1;
  return new;
end;
$$;

create or replace function private.current_hospital_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select hospital_id
  from public.staff_memberships
  where user_id = auth.uid() and active and deleted_at is null
  limit 1
$$;

create or replace function private.current_role_code()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select role_code
  from public.staff_memberships
  where user_id = auth.uid() and active and deleted_at is null
  limit 1
$$;

create or replace function private.current_clinical_scope()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select r.clinical_scope
  from public.staff_memberships m
  join public.roles r on r.code = m.role_code
  where m.user_id = auth.uid() and m.active and m.deleted_at is null
  limit 1
$$;

create or replace function private.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.platform_admins
    where user_id = auth.uid() and active and deleted_at is null
  ) or exists (
    select 1 from public.staff_memberships
    where user_id = auth.uid() and role_code = 'super_admin' and active and deleted_at is null
  )
$$;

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
      and membership.deleted_at is null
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

grant execute on function private.current_hospital_id() to authenticated;
grant execute on function private.current_role_code() to authenticated;
grant execute on function private.current_clinical_scope() to authenticated;
grant execute on function private.is_platform_admin() to authenticated;
grant execute on function private.has_permission(text) to authenticated;
grant execute on function private.can_access_patient(uuid) to authenticated;

-- 3. Staff employee number generator, auto-id triggers, and sync_staff_roles guard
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

create or replace function public.auto_generate_staff_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if TG_OP = 'UPDATE' and new.hospital_id is distinct from old.hospital_id then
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

    if new.employee_number is not distinct from old.employee_number then
      new.employee_number := null;
    end if;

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

drop trigger if exists trg_sync_staff_roles on public.staff_memberships;
create trigger trg_sync_staff_roles
after insert or update of role_code, hospital_id, active, deleted_at on public.staff_memberships
for each row
execute function public.sync_staff_roles();

-- Drop orphan trigger_auto_generate_patient_id if patients lacks a patient_id column
do $$
begin
  if exists (
    select 1 from pg_trigger
    where tgname = 'trigger_auto_generate_patient_id'
      and tgrelid = 'public.patients'::regclass
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'patients'
      and column_name = 'patient_id'
  ) then
    execute 'drop trigger if exists trigger_auto_generate_patient_id on public.patients';
  end if;
end
$$;

-- 4. Ensure every active, non-deleted hospital has at least one active facility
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

-- 5. Repair any missing, inactive, or deleted-hospital staff_memberships rows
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

-- 6. Ensure required clinical permissions and table grants are present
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

grant select, insert, update on public.patients to authenticated;
grant select, insert, update, delete on public.patient_care_teams to authenticated;
grant select, insert, update on public.appointments to authenticated;
grant select, insert, update on public.encounters to authenticated;
grant select, insert, update on public.prescriptions, public.prescription_items to authenticated;
grant select, insert, update on public.lab_orders, public.lab_results to authenticated;
grant select, insert, update on public.invoices, public.invoice_items, public.payments to authenticated;
grant select, insert, update on public.documents to authenticated;
grant select on public.audit_events to authenticated;
grant select, insert, update on public.idempotency_keys to authenticated;

-- 7. Drop 2-column composite FKs referencing staff_memberships(user_id, hospital_id),
-- drop any stale enforce_staff_hospital_membership triggers or public copy, and recreate
-- private.enforce_staff_hospital_membership() using to_jsonb() so 42703 can never occur.
do $$
declare
  v_fk record;
  v_trig record;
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

  for v_trig in
    select t.tgrelid::regclass as table_name, t.tgname
    from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
    where not t.tgisinternal
      and p.proname = 'enforce_staff_hospital_membership'
  loop
    execute format('drop trigger if exists %I on %s', v_trig.tgname, v_trig.table_name);
  end loop;
end
$$;

drop function if exists public.enforce_staff_hospital_membership();

create or replace function private.enforce_staff_hospital_membership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_column_name text := coalesce(TG_ARGV[0], '');
  v_staff_user_id uuid;
  v_old_staff_user_id uuid;
begin
  if v_column_name = '' then
    return new;
  end if;

  v_staff_user_id := nullif(to_jsonb(new) ->> v_column_name, '')::uuid;

  if v_staff_user_id is null then
    return new;
  end if;

  if TG_OP = 'UPDATE' then
    v_old_staff_user_id := nullif(to_jsonb(old) ->> v_column_name, '')::uuid;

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
    v_column_name = 'uploaded_by'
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

create trigger trg_appointments_staff_hospital
before insert or update on public.appointments
for each row
execute function private.enforce_staff_hospital_membership('doctor_user_id');

create trigger trg_encounters_staff_hospital
before insert or update on public.encounters
for each row
execute function private.enforce_staff_hospital_membership('clinician_user_id');

create trigger trg_prescriptions_staff_hospital
before insert or update on public.prescriptions
for each row
execute function private.enforce_staff_hospital_membership('prescriber_user_id');

create trigger trg_lab_orders_staff_hospital
before insert or update on public.lab_orders
for each row
execute function private.enforce_staff_hospital_membership('ordered_by');

create trigger trg_documents_staff_hospital
before insert or update on public.documents
for each row
execute function private.enforce_staff_hospital_membership('uploaded_by');

-- 8. Ensure clinical triggers & audit functions exist cleanly
create or replace function private.assign_appointment_doctor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.patient_care_teams (patient_id, staff_user_id, relationship, assigned_by)
  values (new.patient_id, new.doctor_user_id, 'appointment', auth.uid())
  on conflict (patient_id, staff_user_id)
  do update set active = true, relationship = excluded.relationship;
  return new;
end;
$$;

drop trigger if exists appointment_assigns_doctor on public.appointments;
create trigger appointment_assigns_doctor
after insert or update of doctor_user_id on public.appointments
for each row execute function private.assign_appointment_doctor();

create or replace function private.protect_signed_prescription()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if TG_OP = 'DELETE'
     and (
       old.hospital_id::text = nullif(current_setting('app.purging_hospital_id', true), '')
       or old.id::text = nullif(current_setting('app.deleting_prescription_id', true), '')
     ) then
    return old;
  end if;
  if old.status = 'signed' then
    raise exception 'signed prescriptions are immutable';
  end if;
  if TG_OP = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists prescription_immutable_after_signing on public.prescriptions;
create trigger prescription_immutable_after_signing
before update or delete on public.prescriptions
for each row execute function private.protect_signed_prescription();

create or replace function private.protect_signed_prescription_item()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  parent_status text;
  parent_hospital_id uuid;
  target_prescription_id uuid;
begin
  if TG_OP = 'DELETE' then
    target_prescription_id := old.prescription_id;
  else
    target_prescription_id := new.prescription_id;
  end if;

  select status, hospital_id
  into parent_status, parent_hospital_id
  from public.prescriptions
  where id = target_prescription_id;

  if TG_OP = 'DELETE'
     and (
       parent_hospital_id::text = nullif(current_setting('app.purging_hospital_id', true), '')
       or target_prescription_id::text = nullif(current_setting('app.deleting_prescription_id', true), '')
     ) then
    return old;
  end if;

  if parent_status = 'signed' then
    raise exception 'items on signed prescriptions are immutable';
  end if;

  if TG_OP = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists prescription_items_immutable_after_signing on public.prescription_items;
create trigger prescription_items_immutable_after_signing
before insert or update or delete on public.prescription_items
for each row execute function private.protect_signed_prescription_item();

create or replace function private.capture_row_audit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_data jsonb;
  target_hospital uuid;
  target_id text;
  purging_id text;
begin
  row_data := case when TG_OP = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  target_hospital := coalesce(
    nullif(row_data ->> 'hospital_id', '')::uuid,
    private.current_hospital_id()
  );
  target_id := row_data ->> 'id';
  purging_id := nullif(current_setting('app.purging_hospital_id', true), '');

  if target_hospital is not null
     and (purging_id is null or target_hospital::text <> purging_id) then
    insert into public.audit_events (
      hospital_id, actor_user_id, actor_role, action, entity_type, entity_id, metadata
    )
    values (
      target_hospital,
      auth.uid(),
      private.current_role_code(),
      lower(TG_OP),
      TG_TABLE_NAME,
      target_id,
      jsonb_build_object('source', 'database_trigger')
    );
  end if;
  if TG_OP = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists appointments_version on public.appointments;
create trigger appointments_version before update on public.appointments
for each row execute function private.bump_version();
drop trigger if exists encounters_version on public.encounters;
create trigger encounters_version before update on public.encounters
for each row execute function private.bump_version();
drop trigger if exists prescriptions_version on public.prescriptions;
create trigger prescriptions_version before update on public.prescriptions
for each row execute function private.bump_version();
drop trigger if exists lab_orders_version on public.lab_orders;
create trigger lab_orders_version before update on public.lab_orders
for each row execute function private.bump_version();
drop trigger if exists lab_results_version on public.lab_results;
create trigger lab_results_version before update on public.lab_results
for each row execute function private.bump_version();

drop trigger if exists appointments_audit on public.appointments;
create trigger appointments_audit after insert or update or delete on public.appointments
for each row execute function private.capture_row_audit();
drop trigger if exists encounters_audit on public.encounters;
create trigger encounters_audit after insert or update or delete on public.encounters
for each row execute function private.capture_row_audit();
drop trigger if exists prescriptions_audit on public.prescriptions;
create trigger prescriptions_audit after insert or update or delete on public.prescriptions
for each row execute function private.capture_row_audit();
drop trigger if exists lab_orders_audit on public.lab_orders;
create trigger lab_orders_audit after insert or update or delete on public.lab_orders
for each row execute function private.capture_row_audit();

-- 9. Ensure clinical RLS policies are aligned
alter table public.idempotency_keys enable row level security;
drop policy if exists idempotency_select on public.idempotency_keys;
create policy idempotency_select on public.idempotency_keys
for select to authenticated
using (hospital_id = private.current_hospital_id() and actor_user_id = auth.uid());

drop policy if exists idempotency_insert on public.idempotency_keys;
create policy idempotency_insert on public.idempotency_keys
for insert to authenticated
with check (hospital_id = private.current_hospital_id() and actor_user_id = auth.uid());

drop policy if exists idempotency_update on public.idempotency_keys;
create policy idempotency_update on public.idempotency_keys
for update to authenticated
using (hospital_id = private.current_hospital_id() and actor_user_id = auth.uid())
with check (hospital_id = private.current_hospital_id() and actor_user_id = auth.uid());

drop policy if exists appointments_select on public.appointments;
create policy appointments_select on public.appointments
for select to authenticated
using (
  hospital_id = private.current_hospital_id()
  and private.has_permission('appointments.read')
  and (
    private.current_clinical_scope() = 'all'
    or doctor_user_id = auth.uid()
  )
);

drop policy if exists appointments_insert on public.appointments;
create policy appointments_insert on public.appointments
for insert to authenticated
with check (
  hospital_id = private.current_hospital_id()
  and private.has_permission('appointments.write')
  and created_by = auth.uid()
  and (
    private.current_clinical_scope() = 'all'
    or doctor_user_id = auth.uid()
  )
);

drop policy if exists appointments_update on public.appointments;
create policy appointments_update on public.appointments
for update to authenticated
using (
  hospital_id = private.current_hospital_id()
  and private.has_permission('appointments.write')
  and (private.current_clinical_scope() = 'all' or doctor_user_id = auth.uid())
)
with check (
  hospital_id = private.current_hospital_id()
  and (private.current_clinical_scope() = 'all' or doctor_user_id = auth.uid())
);

drop policy if exists encounters_select on public.encounters;
create policy encounters_select on public.encounters
for select to authenticated
using (private.has_permission('encounters.read') and private.can_access_patient(patient_id));

drop policy if exists encounters_insert on public.encounters;
create policy encounters_insert on public.encounters
for insert to authenticated
with check (
  hospital_id = private.current_hospital_id()
  and private.has_permission('encounters.write')
  and clinician_user_id = auth.uid()
  and private.can_access_patient(patient_id)
);

drop policy if exists encounters_update on public.encounters;
create policy encounters_update on public.encounters
for update to authenticated
using (
  private.has_permission('encounters.write')
  and clinician_user_id = auth.uid()
  and private.can_access_patient(patient_id)
)
with check (hospital_id = private.current_hospital_id() and clinician_user_id = auth.uid());

drop policy if exists prescriptions_select on public.prescriptions;
create policy prescriptions_select on public.prescriptions
for select to authenticated
using (private.has_permission('prescriptions.read') and private.can_access_patient(patient_id));

drop policy if exists prescriptions_insert on public.prescriptions;
create policy prescriptions_insert on public.prescriptions
for insert to authenticated
with check (
  hospital_id = private.current_hospital_id()
  and private.has_permission('prescriptions.write')
  and prescriber_user_id = auth.uid()
  and private.can_access_patient(patient_id)
);

drop policy if exists prescriptions_update on public.prescriptions;
create policy prescriptions_update on public.prescriptions
for update to authenticated
using (
  private.has_permission('prescriptions.write')
  and prescriber_user_id = auth.uid()
  and private.can_access_patient(patient_id)
)
with check (hospital_id = private.current_hospital_id() and prescriber_user_id = auth.uid());

drop policy if exists prescription_items_select on public.prescription_items;
create policy prescription_items_select on public.prescription_items
for select to authenticated
using (
  exists (
    select 1 from public.prescriptions p
    where p.id = prescription_id
      and private.has_permission('prescriptions.read')
      and private.can_access_patient(p.patient_id)
  )
);

drop policy if exists prescription_items_insert on public.prescription_items;
create policy prescription_items_insert on public.prescription_items
for insert to authenticated
with check (
  exists (
    select 1 from public.prescriptions p
    where p.id = prescription_id
      and p.prescriber_user_id = auth.uid()
      and p.status = 'draft'
      and private.has_permission('prescriptions.write')
  )
);

drop policy if exists prescription_items_update on public.prescription_items;
create policy prescription_items_update on public.prescription_items
for update to authenticated
using (
  exists (
    select 1 from public.prescriptions p
    where p.id = prescription_id
      and p.prescriber_user_id = auth.uid()
      and p.status = 'draft'
      and private.has_permission('prescriptions.write')
  )
)
with check (
  exists (
    select 1 from public.prescriptions p
    where p.id = prescription_id
      and p.prescriber_user_id = auth.uid()
      and p.status = 'draft'
      and private.has_permission('prescriptions.write')
  )
);

drop policy if exists lab_orders_select on public.lab_orders;
create policy lab_orders_select on public.lab_orders
for select to authenticated
using (private.has_permission('labs.read') and private.can_access_patient(patient_id));

drop policy if exists lab_orders_insert on public.lab_orders;
create policy lab_orders_insert on public.lab_orders
for insert to authenticated
with check (
  hospital_id = private.current_hospital_id()
  and private.has_permission('labs.write')
  and private.can_access_patient(patient_id)
);

drop policy if exists lab_orders_update on public.lab_orders;
create policy lab_orders_update on public.lab_orders
for update to authenticated
using (private.has_permission('labs.write') and private.can_access_patient(patient_id))
with check (hospital_id = private.current_hospital_id());

drop policy if exists lab_results_select on public.lab_results;
create policy lab_results_select on public.lab_results
for select to authenticated
using (
  exists (
    select 1 from public.lab_orders lo
    where lo.id = lab_order_id
      and private.has_permission('labs.read')
      and private.can_access_patient(lo.patient_id)
  )
);

drop policy if exists lab_results_insert on public.lab_results;
create policy lab_results_insert on public.lab_results
for insert to authenticated
with check (
  recorded_by = auth.uid()
  and private.has_permission('labs.write')
  and exists (
    select 1 from public.lab_orders lo
    where lo.id = lab_order_id and private.can_access_patient(lo.patient_id)
  )
);

drop policy if exists lab_results_update on public.lab_results;
create policy lab_results_update on public.lab_results
for update to authenticated
using (
  private.has_permission('labs.write')
  and exists (
    select 1 from public.lab_orders lo
    where lo.id = lab_order_id and private.can_access_patient(lo.patient_id)
  )
)
with check (
  private.has_permission('labs.write')
  and exists (
    select 1 from public.lab_orders lo
    where lo.id = lab_order_id and private.can_access_patient(lo.patient_id)
  )
);

-- 10. Ensure PostgREST relationships exist cleanly without creating duplicate FKs
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.appointments'::regclass
      and confrelid = 'public.patients'::regclass
  ) then
    begin
      alter table public.appointments
        add constraint appointments_patient_id_hospital_id_fkey
        foreign key (patient_id, hospital_id) references public.patients(id, hospital_id) on delete restrict;
    exception when others then
      null;
    end;
  end if;

  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.prescriptions'::regclass
      and confrelid = 'public.patients'::regclass
  ) then
    begin
      alter table public.prescriptions
        add constraint prescriptions_patient_id_hospital_id_fkey
        foreign key (patient_id, hospital_id) references public.patients(id, hospital_id) on delete restrict;
    exception when others then
      null;
    end;
  end if;

  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.prescriptions'::regclass
      and confrelid = 'public.encounters'::regclass
  ) then
    begin
      alter table public.prescriptions
        add constraint prescriptions_encounter_id_fkey
        foreign key (encounter_id) references public.encounters(id) on delete restrict;
    exception when others then
      null;
    end;
  end if;

  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.prescription_items'::regclass
      and confrelid = 'public.prescriptions'::regclass
  ) then
    begin
      alter table public.prescription_items
        add constraint prescription_items_prescription_id_fkey
        foreign key (prescription_id) references public.prescriptions(id) on delete cascade;
    exception when others then
      null;
    end;
  end if;

  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.lab_orders'::regclass
      and confrelid = 'public.patients'::regclass
  ) then
    begin
      alter table public.lab_orders
        add constraint lab_orders_patient_id_hospital_id_fkey
        foreign key (patient_id, hospital_id) references public.patients(id, hospital_id) on delete restrict;
    exception when others then
      null;
    end;
  end if;

  if not exists (
    select 1 from pg_constraint
    where contype = 'f'
      and conrelid = 'public.lab_results'::regclass
      and confrelid = 'public.lab_orders'::regclass
  ) then
    begin
      alter table public.lab_results
        add constraint lab_results_lab_order_id_fkey
        foreign key (lab_order_id) references public.lab_orders(id) on delete restrict;
    exception when others then
      null;
    end;
  end if;
end
$$;

-- 11. Re-create active_doctor_assignment, claim_command, finish_command, and drop any stale overloads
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

do $$
declare
  v_proc record;
begin
  for v_proc in
    select n.nspname as schema_name,
           p.proname as proc_name,
           pg_get_function_identity_arguments(p.oid) as identity_args
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'list_active_doctors_with_counts',
        'book_appointment',
        'update_appointment',
        'sign_prescription',
        'record_lab_result'
      )
  loop
    execute format(
      'drop function if exists %I.%I(%s)',
      v_proc.schema_name,
      v_proc.proc_name,
      v_proc.identity_args
    );
  end loop;
end
$$;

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

create or replace function public.update_appointment(
  p_appointment_id uuid,
  p_expected_version integer,
  p_starts_at timestamptz,
  p_duration_minutes integer,
  p_status text,
  p_reason text,
  p_administrative_notes text
)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  next_version integer;
begin
  if p_duration_minutes not between 5 and 480
    or p_status not in (
      'scheduled', 'confirmed', 'checked_in', 'in_progress', 'completed', 'cancelled', 'no_show'
    )
  then
    raise exception 'Invalid appointment duration or status' using errcode = '22023';
  end if;

  update public.appointments
  set starts_at = p_starts_at,
      ends_at = p_starts_at + make_interval(mins => p_duration_minutes),
      status = p_status,
      reason = trim(p_reason),
      administrative_notes = nullif(trim(p_administrative_notes), ''),
      cancellation_reason = case
        when p_status = 'cancelled'
          then coalesce(nullif(trim(p_administrative_notes), ''), 'Cancelled by hospital staff')
        else null
      end
  where id = p_appointment_id
    and version = p_expected_version
  returning version into next_version;

  if next_version is null then
    raise exception 'Appointment changed since it was loaded' using errcode = '40001';
  end if;
  return next_version;
end;
$$;

revoke all on function public.update_appointment(uuid, integer, timestamptz, integer, text, text, text) from public, anon;
grant execute on function public.update_appointment(uuid, integer, timestamptz, integer, text, text, text) to authenticated;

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
    or jsonb_typeof(coalesce(p_medicines, '[]'::jsonb)) <> 'array'
  then
    raise exception 'Diagnosis is required'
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

  if jsonb_array_length(coalesce(p_medicines, '[]'::jsonb)) > 0 then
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
    from jsonb_array_elements(coalesce(p_medicines, '[]'::jsonb)) item
    where nullif(trim(item ->> 'name'), '') is not null
      and nullif(trim(item ->> 'dosage'), '') is not null
      and nullif(trim(item ->> 'frequency'), '') is not null
      and nullif(trim(item ->> 'duration'), '') is not null;

    get diagnostics inserted_items = row_count;
    if inserted_items <> jsonb_array_length(coalesce(p_medicines, '[]'::jsonb)) then
      raise exception 'Every medicine requires name, dosage, frequency, and duration'
        using errcode = '22023';
    end if;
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

create or replace function public.delete_prescription(p_prescription_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hospital_id uuid := private.current_hospital_id();
  v_role_code text := private.current_role_code();
  v_target_hospital_id uuid;
begin
  if auth.uid() is null or v_hospital_id is null or v_role_code <> 'clinic_admin' then
    raise exception 'Clinical admin permission is required' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.staff_memberships m
    where m.user_id = auth.uid()
      and m.hospital_id = v_hospital_id
      and m.role_code = 'clinic_admin'
      and m.active
      and m.deleted_at is null
  ) then
    raise exception 'Clinical admin permission is required' using errcode = '42501';
  end if;

  select p.hospital_id
  into v_target_hospital_id
  from public.prescriptions p
  where p.id = p_prescription_id
    and p.hospital_id = v_hospital_id;

  if v_target_hospital_id is null then
    raise exception 'Prescription not found' using errcode = 'P0002';
  end if;

  perform set_config('app.deleting_prescription_id', p_prescription_id::text, true);

  delete from public.prescriptions
  where id = p_prescription_id
    and hospital_id = v_hospital_id;

  perform set_config('app.deleting_prescription_id', '', true);
end;
$$;

revoke all on function public.delete_prescription(uuid) from public, anon;
grant execute on function public.delete_prescription(uuid) to authenticated;

notify pgrst, 'reload schema';
