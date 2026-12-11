-- Allow signing prescriptions without requiring at least one medicine.
-- Diagnosis remains required; if any medicines are provided, each item still requires name, dosage, frequency, and duration.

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

notify pgrst, 'reload schema';
