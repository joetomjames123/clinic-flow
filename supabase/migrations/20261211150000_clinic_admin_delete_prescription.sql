-- Allow Clinical Admins (clinic_admin only) to delete signed or draft prescriptions
-- inside their active hospital, preserving immutability for all other operations.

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
