-- P0 security fix: lock down cloud_chamas.
--
-- Before: policy "cloud_chamas_anon_all" let anyone holding the public anon key
-- SELECT/INSERT/UPDATE/DELETE every row, i.e. enumerate every chama (member
-- names, phones, ledgers) and overwrite or delete them.
--
-- After: anon/authenticated have NO direct table privileges. All access goes
-- through SECURITY DEFINER functions that require the exact share_code:
--   get_chama(code)                 -> payload, rev, updated_at (or no row)
--   get_chama_rev(code)             -> rev only (cheap polling, replaces Realtime)
--   create_chama(code, payload)     -> rev 1, or no row if the code is taken
--   put_chama(code, expected, pl)   -> atomic compare-and-swap on rev
--
-- Realtime postgres_changes on this table stops delivering events once SELECT
-- is revoked (Realtime enforces the subscriber's privileges/RLS). The client now
-- polls get_chama_rev instead, so the table is removed from the realtime
-- publication if it was added.
--
-- Idempotent: safe to run more than once.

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
