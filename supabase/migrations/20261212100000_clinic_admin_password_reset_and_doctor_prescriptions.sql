-- 1. Allow Clinical Admins to reset passwords for users within their active clinic
--    while keeping platform-wide reset access for Super Admins.
-- 2. Enforce at RLS level that doctors only read prescriptions created by/for them.

create or replace function public.admin_reset_user_password(
  p_email text,
  p_new_password text
)
returns jsonb
language plpgsql
security definer
set search_path = 'public', 'extensions', 'auth'
as $$
declare
  v_actor_id uuid := auth.uid();
  v_user_id uuid;
  v_actor_is_super boolean := false;
  v_actor_is_clinic_admin boolean := false;
  v_actor_hospital_id uuid;
  v_target_in_hospital boolean := false;
  v_target_is_super boolean := false;
  v_clean_email text;
begin
  if v_actor_id is not null then
    v_actor_is_super := private.is_platform_admin() or coalesce(private.current_role_code(), '') = 'super_admin';

    if not v_actor_is_super then
      v_actor_is_clinic_admin := (
        coalesce(private.current_role_code(), '') = 'clinic_admin'
        and private.has_permission('people.manage')
      );
      v_actor_hospital_id := private.current_hospital_id();
    end if;
  end if;

  if not v_actor_is_super and not (v_actor_is_clinic_admin and v_actor_hospital_id is not null) then
    return jsonb_build_object('success', false, 'error', 'Only super admin or clinical admin can reset passwords');
  end if;

  if p_email is null or trim(p_email) = '' then
    return jsonb_build_object('success', false, 'error', 'Email is required');
  end if;

  if p_new_password is null or char_length(p_new_password) < 8 then
    return jsonb_build_object('success', false, 'error', 'Password must be at least 8 characters long');
  end if;

  v_clean_email := lower(trim(p_email));

  select id into v_user_id
  from auth.users
  where lower(email) = v_clean_email
  limit 1;

  if v_actor_is_clinic_admin and not v_actor_is_super then
    if v_user_id is not null then
      select exists (
        select 1
        from public.platform_admins pa
        where pa.user_id = v_user_id
          and pa.active = true
          and pa.deleted_at is null
      ) into v_target_is_super;

      if v_target_is_super then
        return jsonb_build_object('success', false, 'error', 'Clinical admin cannot reset Super Admin passwords');
      end if;

      select (
        exists (
          select 1
          from public.staff_roles sr
          where sr.user_id = v_user_id
            and sr.hospital_id = v_actor_hospital_id
            and sr.deleted_at is null
            and sr.role_code <> 'super_admin'
        )
        or exists (
          select 1
          from public.staff_memberships m
          where m.user_id = v_user_id
            and m.hospital_id = v_actor_hospital_id
            and m.deleted_at is null
            and m.role_code <> 'super_admin'
        )
        or exists (
          select 1
          from public.invite_tokens it
          where lower(trim(it.email)) = v_clean_email
            and it.hospital_id = v_actor_hospital_id
            and it.role_code <> 'super_admin'
        )
      ) into v_target_in_hospital;
    else
      select exists (
        select 1
        from public.invite_tokens it
        where lower(trim(it.email)) = v_clean_email
          and it.hospital_id = v_actor_hospital_id
          and it.role_code <> 'super_admin'
      ) into v_target_in_hospital;
    end if;

    if not v_target_in_hospital then
      return jsonb_build_object('success', false, 'error', 'You can only reset passwords for users within your clinic');
    end if;
  end if;

  if v_user_id is not null then
    update auth.users
    set encrypted_password = extensions.crypt(p_new_password, extensions.gen_salt('bf')),
        email_confirmed_at = coalesce(email_confirmed_at, now()),
        updated_at = now(),
        banned_until = null,
        raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) - 'banned' - 'deleted' - 'permanently_deleted',
        confirmation_token = coalesce(confirmation_token, ''),
        recovery_token = coalesce(recovery_token, ''),
        email_change_token_new = coalesce(email_change_token_new, ''),
        email_change = coalesce(email_change, '')
    where id = v_user_id;

    update public.staff_memberships
    set active = true,
        status = 'Active',
        updated_at = now()
    where user_id = v_user_id
      and deleted_at is null
      and (v_actor_is_super or hospital_id = v_actor_hospital_id)
      and (active = false or status in ('Inactive', 'Invited'));
  else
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
      v_clean_email,
      extensions.crypt(p_new_password, extensions.gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('full_name', split_part(v_clean_email, '@', 1)),
      now(), now(),
      '', '', '', ''
    );

    insert into public.profiles (id, display_name, email)
    values (v_user_id, split_part(v_clean_email, '@', 1), v_clean_email)
    on conflict (id) do update set
      email = excluded.email;

    declare
      v_token_rec record;
    begin
      select * into v_token_rec
      from public.invite_tokens
      where lower(email) = v_clean_email
        and (v_actor_is_super or hospital_id = v_actor_hospital_id)
      order by created_at desc
      limit 1;

      if v_token_rec.id is not null then
        update public.profiles
        set display_name = coalesce(nullif(trim(v_token_rec.full_name), ''), display_name),
            phone = coalesce(nullif(trim(v_token_rec.phone), ''), phone)
        where id = v_user_id;

        if v_token_rec.hospital_id is not null and v_token_rec.role_code <> 'super_admin' then
          insert into public.staff_memberships (
            user_id, hospital_id, facility_id, department_id,
            role_code, active, specialty, shift, gender, qualification,
            medical_registration_number, experience_years, consultation_fee,
            working_hours, administrative_notes, status
          ) values (
            v_user_id, v_token_rec.hospital_id, v_token_rec.facility_id, v_token_rec.department_id,
            v_token_rec.role_code, true, nullif(trim(v_token_rec.specialty), ''), nullif(trim(v_token_rec.shift), ''),
            nullif(trim(v_token_rec.gender), ''), nullif(trim(v_token_rec.qualification), ''),
            nullif(trim(v_token_rec.medical_registration_number), ''), v_token_rec.experience_years, v_token_rec.consultation_fee,
            v_token_rec.working_hours, v_token_rec.administrative_notes, 'Active'
          )
          on conflict (user_id) do update set
            active = true,
            status = 'Active',
            deleted_at = null,
            role_code = excluded.role_code,
            hospital_id = excluded.hospital_id,
            updated_at = now();

          insert into public.staff_roles (user_id, hospital_id, role_code)
          values (v_user_id, v_token_rec.hospital_id, v_token_rec.role_code)
          on conflict do nothing;
        end if;

        if v_token_rec.role_code = 'super_admin' and v_actor_is_super then
          insert into public.platform_admins (user_id, active)
          values (v_user_id, true)
          on conflict (user_id) do update set active = true, deleted_at = null, updated_at = now();
        end if;

        update public.invite_tokens
        set used_at = now()
        where id = v_token_rec.id;
      end if;
    end;
  end if;

  update public.invite_tokens
  set used_at = now()
  where lower(email) = v_clean_email
    and used_at is null
    and (v_actor_is_super or hospital_id = v_actor_hospital_id);

  return jsonb_build_object(
    'success', true,
    'userId', v_user_id,
    'email', v_clean_email,
    'message', 'Password updated successfully'
  );

exception when others then
  return jsonb_build_object('success', false, 'error', sqlerrm);
end;
$$;

grant execute on function public.admin_reset_user_password(text, text) to authenticated;

drop policy if exists prescriptions_select on public.prescriptions;
create policy prescriptions_select on public.prescriptions
for select to authenticated
using (
  private.has_permission('prescriptions.read')
  and private.can_access_patient(patient_id)
  and (
    coalesce(private.current_role_code(), '') <> 'doctor'
    or prescriber_user_id = auth.uid()
  )
);

drop policy if exists prescription_items_select on public.prescription_items;
create policy prescription_items_select on public.prescription_items
for select to authenticated
using (
  exists (
    select 1 from public.prescriptions p
    where p.id = prescription_id
      and private.has_permission('prescriptions.read')
      and private.can_access_patient(p.patient_id)
      and (
        coalesce(private.current_role_code(), '') <> 'doctor'
        or p.prescriber_user_id = auth.uid()
      )
  )
);

notify pgrst, 'reload schema';
