create or replace function public.verify_banned_user_credentials(
  p_email text,
  p_password text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user record;
begin
  if nullif(trim(coalesce(p_email, '')), '') is null
    or coalesce(p_password, '') = '' then
    return false;
  end if;

  select
    u.encrypted_password,
    u.banned_until,
    u.raw_app_meta_data
  into v_user
  from auth.users u
  where lower(u.email) = lower(trim(p_email))
  limit 1;

  if not found
    or v_user.encrypted_password is null
    or v_user.encrypted_password !~ '^\$2[abxy]?\$[0-9]{2}\$' then
    return false;
  end if;

  if not (
    (v_user.banned_until is not null and v_user.banned_until > now())
    or coalesce(v_user.raw_app_meta_data->>'banned', '') = 'true'
  ) then
    return false;
  end if;

  return coalesce(
    v_user.encrypted_password = extensions.crypt(p_password, v_user.encrypted_password),
    false
  );
end;
$$;

revoke all on function public.verify_banned_user_credentials(text, text) from public;
grant execute on function public.verify_banned_user_credentials(text, text) to anon, authenticated, service_role;
notify pgrst, 'reload schema';
