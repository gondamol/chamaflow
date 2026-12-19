-- P1b sync atomicity: make cloud pushes retry-safe (idempotent).
--
-- Problem: put_chama/create_chama are atomic, but not idempotent. If the
-- server applies a push and the response is lost (flaky mobile data), the
-- client retry is misreported:
--   * put_chama retry  -> "Remote changed ... Pull first" (false conflict;
--     the cloud already holds this device's write);
--   * create_chama     -> the client generated a fresh share code on every
--     attempt, leaving orphan groups in the cloud.
--
-- Fix: every push carries a client-generated push id (uuid). The row records
-- the id of the last write that landed. A retry with the same push id that
-- finds its own write already applied is acknowledged as a replay instead of a
-- conflict, provided no other write has landed since (rev check). The v1
-- functions are left untouched so clients that are not
-- upgraded keep working, and upgraded clients fall back to v1 until this
-- migration is applied.
--
-- NOT APPLIED automatically. Apply manually in the Supabase SQL editor after
-- 20261218000000_lock_cloud_chamas.sql. Idempotent: safe to run more than once.

begin;

alter table public.cloud_chamas add column if not exists last_push_id uuid;

-- create_chama_v2: returns (ok, rev, replay).
--   ok=true,  replay=false : created at rev 1.
--   ok=true,  replay=true  : this push id already created the row (lost ack).
--   ok=false               : the code belongs to another group; rev = its rev.
create or replace function public.create_chama_v2(p_code text, p_payload jsonb, p_push_id uuid)
returns table (ok boolean, rev bigint, replay boolean)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
  v_last uuid;
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  if not public._cloud_chama_payload_ok(p_payload) then
    raise exception 'payload must be a JSON object of at most 1 MiB' using errcode = '22023';
  end if;
  if p_push_id is null then
    raise exception 'push id required' using errcode = '22023';
  end if;

  insert into public.cloud_chamas (share_code, payload, rev, updated_at, last_push_id)
  values (p_code, p_payload, 1, now(), p_push_id)
  on conflict (share_code) do nothing
  returning cloud_chamas.rev into v_rev;

  if found then
    return query select true, v_rev, false;
    return;
  end if;

  select c.rev, c.last_push_id into v_rev, v_last
    from public.cloud_chamas c where c.share_code = p_code;
  -- Replay only if our create is still the latest write (rev 1, our push id).
  if v_last = p_push_id and v_rev = 1 then
    return query select true, v_rev, true;
  else
    return query select false, v_rev, false;
  end if;
end;
$$;

-- put_chama_v2: atomic compare-and-swap on rev, idempotent per push id.
--   ok=true,  replay=false : written; rev = p_expected_rev + 1.
--   ok=true,  replay=true  : the latest write already is this push id (lost ack).
--   ok=false               : conflict; rev = current remote rev (null if missing).
create or replace function public.put_chama_v2(
  p_code text,
  p_expected_rev bigint,
  p_payload jsonb,
  p_push_id uuid
)
returns table (ok boolean, rev bigint, replay boolean)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
  v_last uuid;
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
  if p_push_id is null then
    raise exception 'push id required' using errcode = '22023';
  end if;

  update public.cloud_chamas c
     set payload = p_payload,
         rev = c.rev + 1,
         updated_at = now(),
         last_push_id = p_push_id
   where c.share_code = p_code
     and c.rev = p_expected_rev
  returning c.rev into v_rev;

  if found then
    return query select true, v_rev, false;
    return;
  end if;

  select c.rev, c.last_push_id into v_rev, v_last
    from public.cloud_chamas c where c.share_code = p_code;
  -- Replay only if our write is still the latest one: it set last_push_id and
  -- produced exactly p_expected_rev + 1. Any later write (v1 or v2) bumps rev.
  if v_last = p_push_id and v_rev = p_expected_rev + 1 then
    return query select true, v_rev, true;
  else
    return query select false, v_rev, false;
  end if;
end;
$$;

revoke all on function public.create_chama_v2(text, jsonb, uuid) from public;
revoke all on function public.put_chama_v2(text, bigint, jsonb, uuid) from public;
grant execute on function public.create_chama_v2(text, jsonb, uuid) to anon, authenticated;
grant execute on function public.put_chama_v2(text, bigint, jsonb, uuid) to anon, authenticated;

commit;
