-- ChamaFlow multi-device cloud (run in Supabase SQL editor for a FRESH install).
-- Informal-first: share_code is the "password" for treasurer + secretary devices.
--
-- Security model: the anon key has NO direct access to cloud_chamas. Clients can
-- only call the SECURITY DEFINER RPCs below, each of which requires the exact
-- 8-char share code. Existing projects: apply
-- migrations/20261218000000_lock_cloud_chamas.sql instead (same statements).
-- Then (fresh installs too) apply, in order:
--   migrations/20261219000000_idempotent_chama_push.sql  (retry-safe pushes, v2)
--   migrations/20261220000000_accounts_roles_audit.sql   (sign-in, roles, server
--     audit trail, safe board links, STK records; protected groups refuse v1/v2)
-- Clients fall back to older functions until each is applied. See DEPLOY.md.

create table if not exists public.cloud_chamas (
  share_code text primary key,
  payload jsonb not null,
  rev bigint not null default 1,
  updated_at timestamptz not null default now()
);

create index if not exists cloud_chamas_updated_at_idx on public.cloud_chamas (updated_at desc);

begin;

-- 1. Remove the open policy and all direct table access for API roles.
drop policy if exists "cloud_chamas_anon_all" on public.cloud_chamas;
alter table public.cloud_chamas enable row level security;
revoke all on table public.cloud_chamas from anon, authenticated;
revoke all on table public.cloud_chamas from public;
-- No policies are created: with RLS on and no policy, even a re-granted role sees nothing.

-- 2. Stop broadcasting row changes through Realtime (no longer used by the client).
do $$
begin
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'cloud_chamas'
  ) then
    execute 'alter publication supabase_realtime drop table public.cloud_chamas';
  end if;
end
$$;

-- 3. Validation helpers.
-- Share codes: exactly 8 chars from the client alphabet (no 0/O/1/I).
create or replace function public._cloud_chama_code_ok(p_code text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_code is not null and p_code ~ '^[A-HJ-NP-Z2-9]{8}$';
$$;

-- Payload: must be a JSON object, at most 1 MiB serialized.
create or replace function public._cloud_chama_payload_ok(p_payload jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_payload is not null
     and jsonb_typeof(p_payload) = 'object'
     and octet_length(p_payload::text) <= 1048576;
$$;

revoke all on function public._cloud_chama_code_ok(text) from public, anon, authenticated;
revoke all on function public._cloud_chama_payload_ok(jsonb) from public, anon, authenticated;

-- 4. Read one chama by exact code.
create or replace function public.get_chama(p_code text)
returns table (payload jsonb, rev bigint, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  return query
    select c.payload, c.rev, c.updated_at
    from public.cloud_chamas c
    where c.share_code = p_code;
end;
$$;

-- 5. Cheap revision probe for polling.
create or replace function public.get_chama_rev(p_code text)
returns bigint
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  select c.rev into v_rev from public.cloud_chamas c where c.share_code = p_code;
  return v_rev; -- null when not found
end;
$$;

-- 6. Create a new chama. Returns 1 on success, null if the code already exists
--    (caller should generate a new code). Never overwrites.
create or replace function public.create_chama(p_code text, p_payload jsonb)
returns bigint
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  if not public._cloud_chama_payload_ok(p_payload) then
    raise exception 'payload must be a JSON object of at most 1 MiB' using errcode = '22023';
  end if;
  insert into public.cloud_chamas (share_code, payload, rev, updated_at)
  values (p_code, p_payload, 1, now())
  on conflict (share_code) do nothing
  returning rev into v_rev;
  return v_rev;
end;
$$;

-- 7. Atomic compare-and-swap update. Succeeds only if the stored rev equals
--    p_expected_rev; then rev becomes p_expected_rev + 1.
--    Returns (ok, rev): ok=true with the new rev, or ok=false with the current
--    remote rev (null if the code does not exist).
create or replace function public.put_chama(p_code text, p_expected_rev bigint, p_payload jsonb)
returns table (ok boolean, rev bigint)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  if p_expected_rev is null or p_expected_rev < 1 then
    raise exception 'expected rev must be >= 1' using errcode = '22023';
  end if;
  if not public._cloud_chama_payload_ok(p_payload) then
    raise exception 'payload must be a JSON object of at most 1 MiB' using errcode = '22023';
  end if;

  update public.cloud_chamas c
     set payload = p_payload,
         rev = c.rev + 1,
         updated_at = now()
   where c.share_code = p_code
     and c.rev = p_expected_rev
  returning c.rev into v_rev;

  if found then
    return query select true, v_rev;
  else
    select c.rev into v_rev from public.cloud_chamas c where c.share_code = p_code;
    return query select false, v_rev;
  end if;
end;
$$;

-- 8. Execute grants: only the four public RPCs, only to API roles.
revoke all on function public.get_chama(text) from public;
revoke all on function public.get_chama_rev(text) from public;
revoke all on function public.create_chama(text, jsonb) from public;
revoke all on function public.put_chama(text, bigint, jsonb) from public;
grant execute on function public.get_chama(text) to anon, authenticated;
grant execute on function public.get_chama_rev(text) to anon, authenticated;
grant execute on function public.create_chama(text, jsonb) to anon, authenticated;
grant execute on function public.put_chama(text, bigint, jsonb) to anon, authenticated;

commit;
