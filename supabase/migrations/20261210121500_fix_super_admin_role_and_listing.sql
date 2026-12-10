-- Ensure super_admin is strictly a platform-wide role (never scoped to a clinic)
-- and always returned in list_current_staff with hospital_id = null.

-- 1. Remove any clinic-scoped super_admin rows from staff_roles
delete from public.staff_roles
where role_code = 'super_admin';

-- 2. Prevent sync_staff_roles trigger from inserting super_admin into staff_roles
create or replace function public.sync_staff_roles()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role_code <> 'super_admin' then
    insert into public.staff_roles (user_id, hospital_id, role_code)
    values (new.user_id, new.hospital_id, new.role_code)
    on conflict do nothing;
  end if;
  return new;
end;
$$;

-- 3. Allow switching to super_admin without binding it to any clinic hospital_id
create or replace function public.switch_active_role(p_role_code text, p_hospital_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_has_role boolean;
begin
  if p_role_code = 'super_admin' then
    select exists(
      select 1
      from public.platform_admins
      where user_id = auth.uid()
        and active = true
    ) into v_has_role;

    if not v_has_role then
      return jsonb_build_object('success', false, 'error', 'You do not have permission to switch to this role.');
    end if;

    -- Keep existing hospital_id on staff_memberships to satisfy its NOT NULL constraint
    -- without storing super_admin in clinic-scoped staff_roles.
    update public.staff_memberships
    set role_code = 'super_admin',
        updated_at = now()
    where user_id = auth.uid();

    return jsonb_build_object('success', true, 'role_code', 'super_admin', 'hospital_id', null);
  end if;

  select exists(
    select 1
    from public.staff_roles
    where user_id = auth.uid()
      and role_code = p_role_code
      and hospital_id = p_hospital_id
  ) into v_has_role;

  if not v_has_role then
    return jsonb_build_object('success', false, 'error', 'You do not have permission to switch to this role.');
  end if;

  update public.staff_memberships
  set role_code = p_role_code,
      hospital_id = p_hospital_id,
      updated_at = now()
  where user_id = auth.uid();

  if not found then
    insert into public.staff_memberships (user_id, role_code, hospital_id, active, status)
    values (auth.uid(), p_role_code, p_hospital_id, true, 'Active');
  end if;

  return jsonb_build_object('success', true, 'role_code', p_role_code, 'hospital_id', p_hospital_id);
end;
$$;

grant execute on function public.switch_active_role(text, uuid) to authenticated;

-- 4. Update list_current_staff to never emit clinic-scoped super_admin rows from staff_roles
-- and to always emit platform_admins as global super_admin rows (hospital_id = null).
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
  join public.profiles profile on profile.id = sr.user_id
  left join public.staff_memberships membership on membership.user_id = sr.user_id and membership.hospital_id = sr.hospital_id
  left join auth.users invited_user on invited_user.id = sr.user_id
  where sr.role_code <> 'super_admin'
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
  where invite.used_at is null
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
notify pgrst, 'reload schema';
