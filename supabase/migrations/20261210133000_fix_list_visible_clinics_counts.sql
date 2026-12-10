-- Fix list_visible_clinics role counts when a user belongs to multiple clinics.
-- staff_memberships has a single row per user_id storing the currently active clinic,
-- so joining m.hospital_id = sr.hospital_id excluded valid roles held in other clinics.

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
        and coalesce(m.active, true)
        and m.deleted_at is null
        and u.email_confirmed_at is not null
    ),
    (
      select count(distinct sr.user_id)
      from public.staff_roles sr
      left join public.staff_memberships m on m.user_id = sr.user_id
      left join auth.users u on u.id = sr.user_id
      where sr.hospital_id = h.id
        and sr.role_code = 'receptionist'
        and coalesce(m.active, true)
        and m.deleted_at is null
        and u.email_confirmed_at is not null
    ),
    (
      select count(distinct sr.user_id)
      from public.staff_roles sr
      left join public.staff_memberships m on m.user_id = sr.user_id
      left join auth.users u on u.id = sr.user_id
      where sr.hospital_id = h.id
        and sr.role_code = 'clinic_admin'
        and coalesce(m.active, true)
        and m.deleted_at is null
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

notify pgrst, 'reload schema';
