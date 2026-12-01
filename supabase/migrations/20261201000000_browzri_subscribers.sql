-- Browzri invitation-only subscriptions. Passwords remain PBKDF2 hashes generated in the Worker.
create schema if not exists app_private;
revoke all on schema app_private from public, anon, authenticated;

create table if not exists app_private.browzri_worker_secret (
  singleton boolean primary key default true check (singleton),
  secret text not null
);
revoke all on table app_private.browzri_worker_secret from public, anon, authenticated;

create table if not exists public.browzri_subscribers (
  email text primary key,
  password_hash text,
  created_at bigint not null default ((extract(epoch from pg_catalog.now()) * 1000)::bigint),
  expires_at bigint,
  disabled boolean not null default false,
  last_login bigint,
  last_active_at bigint
);
create index if not exists browzri_subscribers_last_active_idx on public.browzri_subscribers (last_active_at desc);
alter table public.browzri_subscribers enable row level security;
revoke all on table public.browzri_subscribers from public, anon, authenticated;

create or replace function public.browzri_user_store(
  p_secret text,
  p_action text,
  p_email text default null,
  p_data jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, app_private
as $$
declare
  v_user public.browzri_subscribers%rowtype;
  v_result jsonb;
  v_item text;
  v_exp bigint;
  v_days bigint;
  v_added integer := 0;
  v_existing integer := 0;
  v_rows integer := 0;
  v_now bigint := (extract(epoch from pg_catalog.now()) * 1000)::bigint;
begin
  if not exists (
    select 1 from app_private.browzri_worker_secret s
    where s.singleton is true and s.secret = p_secret
  ) then
    raise exception 'unauthorized' using errcode = '42501';
  end if;

  if p_action = 'get' then
    select to_jsonb(u) into v_result from public.browzri_subscribers u where u.email = p_email;
    return v_result;
  elsif p_action = 'list' then
    select coalesce(jsonb_agg(jsonb_build_object(
      'email', u.email,
      'password_hash', case when u.password_hash is null then null else 'stored' end,
      'created_at', u.created_at,
      'expires_at', u.expires_at,
      'disabled', u.disabled,
      'last_login', u.last_login,
      'last_active_at', u.last_active_at
    ) order by u.created_at desc), '[]'::jsonb)
    into v_result from public.browzri_subscribers u;
    return v_result;
  elsif p_action = 'add' then
    v_exp := nullif(p_data->>'expires_at', '')::bigint;
    for v_item in select jsonb_array_elements_text(coalesce(p_data->'emails', '[]'::jsonb)) loop
      insert into public.browzri_subscribers(email, expires_at)
      values (pg_catalog.lower(pg_catalog.btrim(v_item)), v_exp)
      on conflict (email) do nothing;
      get diagnostics v_rows = row_count;
      if v_rows = 1 then v_added := v_added + 1; else v_existing := v_existing + 1; end if;
    end loop;
    return jsonb_build_object('added', v_added, 'existing', v_existing);
  elsif p_action = 'register' then
    select * into v_user from public.browzri_subscribers where email = p_email for update;
    if not found then return jsonb_build_object('ok', false, 'code', 'not_subscribed'); end if;
    if v_user.disabled then return jsonb_build_object('ok', false, 'code', 'disabled'); end if;
    if v_user.expires_at is not null and v_user.expires_at <= v_now then return jsonb_build_object('ok', false, 'code', 'expired'); end if;
    if v_user.password_hash is not null then return jsonb_build_object('ok', false, 'code', 'exists'); end if;
    update public.browzri_subscribers
      set password_hash = p_data->>'password_hash', last_login = v_now, last_active_at = v_now
      where email = p_email;
    return jsonb_build_object('ok', true, 'expires_at', v_user.expires_at);
  elsif p_action = 'login' then
    update public.browzri_subscribers set last_login = v_now, last_active_at = v_now where email = p_email;
    return jsonb_build_object('ok', found);
  elsif p_action = 'touch' then
    update public.browzri_subscribers set last_active_at = v_now where email = p_email;
    return jsonb_build_object('ok', found);
  elsif p_action = 'patch' then
    select * into v_user from public.browzri_subscribers where email = p_email for update;
    if not found then return null; end if;
    if p_data ? 'add_days' and jsonb_typeof(p_data->'add_days') = 'number' then
      v_days := (p_data->>'add_days')::bigint;
      update public.browzri_subscribers set expires_at = greatest(v_now, coalesce(expires_at, 0)) + v_days * 86400000 where email = p_email;
    end if;
    if p_data ? 'expires_at' then
      update public.browzri_subscribers set expires_at = nullif(p_data->>'expires_at', '')::bigint where email = p_email;
    end if;
    if p_data ? 'disabled' and jsonb_typeof(p_data->'disabled') = 'boolean' then
      update public.browzri_subscribers set disabled = (p_data->>'disabled')::boolean where email = p_email;
    end if;
    if coalesce((p_data->>'clear_password')::boolean, false) then
      update public.browzri_subscribers set password_hash = null where email = p_email;
    end if;
    select * into v_user from public.browzri_subscribers where email = p_email;
    return to_jsonb(v_user);
  elsif p_action = 'remove' then
    delete from public.browzri_subscribers where email = p_email;
    return jsonb_build_object('ok', found);
  else
    raise exception 'unknown action' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.browzri_user_store(text, text, text, jsonb) from public, authenticated;
grant execute on function public.browzri_user_store(text, text, text, jsonb) to anon;
