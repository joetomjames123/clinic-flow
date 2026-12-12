-- Fix Settings Clinic Profile updates by Clinical Admins and ensure
-- list_current_staff() exposes invited_at cleanly for immediate Invited/Active visibility.

begin;

-- 1. Allow Clinical Admins to update their own clinic profile via update_platform_clinic
-- while keeping Super Admin access across all clinics.
create or replace function public.update_platform_clinic(
  p_hospital_id uuid,
  p_name text,
  p_configuration jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_platform_admin boolean := private.is_platform_admin();
  v_actor_role text := coalesce(private.current_role_code(), '');
  v_can_clinic_admin_edit boolean := false;
begin
  v_can_clinic_admin_edit := (
    v_actor_role = 'clinic_admin'
    and p_hospital_id = private.current_hospital_id()
    and (
      private.has_permission('settings.manage')
      or private.has_permission('people.manage')
    )
  );

  if not v_is_platform_admin and not v_can_clinic_admin_edit then
    raise exception 'Platform administrator permission is required' using errcode = '42501';
  end if;

  if nullif(trim(p_name), '') is null
     or char_length(trim(p_name)) not between 2 and 160
     or jsonb_typeof(coalesce(p_configuration, '{}'::jsonb)) <> 'object' then
    raise exception 'Invalid clinic details' using errcode = '22023';
  end if;

  update public.hospitals
  set
    name = trim(p_name),
    configuration = coalesce(configuration, '{}'::jsonb) || coalesce(p_configuration, '{}'::jsonb)
  where id = p_hospital_id
    and not (coalesce(configuration, '{}'::jsonb) ? 'deleted_at')
    and coalesce(configuration->>'purged', 'false') <> 'true';

  if not found then
    raise exception 'Clinic not found' using errcode = 'P0002';
  end if;

  insert into public.audit_events (
    hospital_id,
    actor_user_id,
    actor_role,
    action,
    entity_type,
    entity_id
  ) values (
    p_hospital_id,
    auth.uid(),
    case when v_is_platform_admin and v_actor_role <> 'clinic_admin' then 'super_admin' else v_actor_role end,
    'clinic.updated',
    'hospital',
    p_hospital_id::text
  );
end;
$$;

revoke all on function public.update_platform_clinic(uuid, text, jsonb) from public, anon;
grant execute on function public.update_platform_clinic(uuid, text, jsonb) to authenticated;

-- 2. Return invited_at from list_current_staff() and use deterministic invite deduplication
-- so newly invited staff appear immediately with their live Invited / Active / Expired / Inactive status.
drop function if exists public.list_current_staff();

create function public.list_current_staff()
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
  employee_number text,
  invited_at timestamptz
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
    case when membership.hospital_id = sr.hospital_id then membership.employee_number else null end as employee_number,
    coalesce(sr.created_at, membership.created_at, profile.created_at) as invited_at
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
        and (private.has_permission('people.read') or private.has_permission('people.manage'))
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
    null::text as employee_number,
    coalesce(pa.created_at, profile.created_at) as invited_at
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
    null::text as employee_number,
    invite.created_at as invited_at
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
        and (
          newer.created_at > invite.created_at
          or (newer.created_at = invite.created_at and newer.id > invite.id)
        )
    )
    and (
      private.is_platform_admin()
      or (
        invite.hospital_id = private.current_hospital_id()
        and (private.has_permission('people.read') or private.has_permission('people.manage'))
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
    null::text as employee_number,
    profile.created_at as invited_at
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

revoke all on function public.list_current_staff() from public, anon;
grant execute on function public.list_current_staff() to authenticated;

commit;
