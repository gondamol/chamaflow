-- Accounts, roles, server-side audit trail, public board token, M-Pesa results.
--
-- Before: the 8-character share code was the only credential. Whoever had it
-- (including anyone given the "live board" link, which contains it) could read
-- every member's name, phone and ledger and overwrite the whole group.
--
-- After (per group, once a signed-in user "protects" it):
--   * Access needs a Supabase Auth account with a membership in the group.
--     Roles: chair, treasurer, secretary, member.
--       chair      everything, manages roles and invites
--       treasurer  all ledger changes, invites secretaries and members
--       secretary  members, meeting dates, payout order and logging claims
--                  ("Nililipa"); cannot confirm money, pay out, lend or fine
--       member     read-only (whole group ledger: chama transparency norm)
--   * The share code alone no longer works for protected groups: the v1/v2
--     RPCs refuse them.
--   * Writes (put_chama_v3) are checked in the database: existing money rows
--     cannot be changed or removed (corrections must be new reversing rows),
--     claims may only move claimed -> confirmed|rejected, members cannot be
--     deleted, every ledger change must come with new history entries, and the
--     secretary limits above are enforced on the data, not on the UI.
--   * History entries are copied into chama_audit with the signed-in user, role
--     and server time. chama_audit is append-only (trigger + no write grants).
--   * The public board is served from a separate random board_token, so the
--     link shared in WhatsApp no longer contains a credential.
--   * STK push results from the Daraja callback are stored (service role only)
--     so the treasurer can see the M-Pesa receipt before confirming.
--
-- Unprotected (legacy) groups keep working exactly as before until protected.
--
-- Depends on: Supabase Auth (auth.uid(), auth.jwt()), gen_random_uuid() (PG13+),
-- sha256() (PG11+), and the roles anon, authenticated, service_role.
-- NOT APPLIED automatically. Apply after 20261219000000_idempotent_chama_push.sql.
-- Idempotent: safe to run more than once.

begin;

-- ─── 1. Tables ───

alter table public.cloud_chamas add column if not exists board jsonb;
alter table public.cloud_chamas add column if not exists board_token text;
create unique index if not exists cloud_chamas_board_token_idx
  on public.cloud_chamas (board_token) where board_token is not null;

create table if not exists public.chama_memberships (
  share_code text not null references public.cloud_chamas (share_code) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('chair', 'treasurer', 'secretary', 'member')),
  member_ref text,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  created_by uuid,
  primary key (share_code, user_id)
);
create index if not exists chama_memberships_user_idx on public.chama_memberships (user_id);

create table if not exists public.chama_invites (
  token_hash bytea primary key,
  share_code text not null references public.cloud_chamas (share_code) on delete cascade,
  role text not null check (role in ('chair', 'treasurer', 'secretary', 'member')),
  member_ref text,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_by uuid,
  used_at timestamptz
);
create index if not exists chama_invites_code_idx on public.chama_invites (share_code);

create table if not exists public.chama_audit (
  share_code text not null references public.cloud_chamas (share_code) on delete cascade,
  seq integer not null,
  entry_id text not null,
  entry_hash text not null,
  prev_hash text not null,
  action text not null,
  summary text not null,
  pot_delta_cents bigint,
  client_actor text,
  client_at text,
  actor_user_id uuid,
  actor_role text,
  actor_label text,
  push_rev bigint,
  received_at timestamptz not null default now(),
  primary key (share_code, seq)
);

create table if not exists public.mpesa_stk_requests (
  checkout_request_id text primary key,
  merchant_request_id text,
  share_code text not null references public.cloud_chamas (share_code) on delete cascade,
  member_ref text,
  amount integer not null,
  phone_last3 text,
  status text not null default 'pending' check (status in ('pending', 'success', 'failed')),
  result_code integer,
  result_desc text,
  mpesa_receipt text,
  paid_amount numeric,
  requested_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mpesa_stk_requests_code_idx on public.mpesa_stk_requests (share_code, created_at desc);

-- ─── 2. Append-only history ───

create or replace function public._chama_audit_immutable()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  -- Data-protection erasure requests: an operator runs
  --   set local chamaflow.allow_purge = 'on'; delete from cloud_chamas where share_code = ...;
  if tg_op = 'DELETE' and coalesce(current_setting('chamaflow.allow_purge', true), '') = 'on' then
    return old;
  end if;
  raise exception 'chama_audit is append-only' using errcode = '42501';
end;
$$;

drop trigger if exists chama_audit_no_update on public.chama_audit;
create trigger chama_audit_no_update
  before update or delete on public.chama_audit
  for each row execute function public._chama_audit_immutable();
drop trigger if exists chama_audit_no_truncate on public.chama_audit;
create trigger chama_audit_no_truncate
  before truncate on public.chama_audit
  for each statement execute function public._chama_audit_immutable();

-- ─── 3. Row level security and grants (no direct writes for API roles) ───

alter table public.chama_memberships enable row level security;
alter table public.chama_invites enable row level security;
alter table public.chama_audit enable row level security;
alter table public.mpesa_stk_requests enable row level security;

revoke all on table public.chama_memberships from public, anon, authenticated;
revoke all on table public.chama_invites from public, anon, authenticated;
revoke all on table public.chama_audit from public, anon, authenticated;
revoke all on table public.mpesa_stk_requests from public, anon, authenticated;

-- Signed-in users may read their own memberships and the history of their groups.
grant select on table public.chama_memberships to authenticated;
grant select on table public.chama_audit to authenticated;

drop policy if exists chama_memberships_self on public.chama_memberships;
create policy chama_memberships_self on public.chama_memberships
  for select to authenticated
  using (user_id = auth.uid());

drop policy if exists chama_audit_members on public.chama_audit;
create policy chama_audit_members on public.chama_audit
  for select to authenticated
  using (exists (
    select 1 from public.chama_memberships m
    where m.share_code = chama_audit.share_code and m.user_id = auth.uid()
  ));
-- chama_invites and mpesa_stk_requests: no policies, reachable only through the RPCs below.

-- ─── 4. Helpers (not callable by API roles) ───

create or replace function public._jarr(j jsonb)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select case when jsonb_typeof(j) = 'array' then j else '[]'::jsonb end;
$$;

create or replace function public._chama_claimed(p_code text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (select 1 from public.chama_memberships m where m.share_code = p_code);
$$;

create or replace function public._chama_role(p_code text)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select m.role from public.chama_memberships m
  where m.share_code = p_code and m.user_id = auth.uid();
$$;

-- Label recorded in history: the verified email/phone from the session token,
-- with the self-chosen display name in front when one is given. The name alone
-- is never trusted as identity (actor_user_id is the real identity).
create or replace function public._caller_label(p_display_name text)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select left(
    case
      when v.verified is null then coalesce(v.name, 'user')
      when v.name is null or v.name = v.verified then v.verified
      else v.name || ' (' || v.verified || ')'
    end, 120)
  from (
    select nullif(btrim(left(p_display_name, 60)), '') as name,
           coalesce(nullif(auth.jwt() ->> 'email', ''), nullif(auth.jwt() ->> 'phone', '')) as verified
  ) v;
$$;

create or replace function public._new_board_token()
returns text
language sql
volatile
set search_path = public, pg_temp
as $$
  select replace(gen_random_uuid()::text, '-', '');
$$;

create or replace function public._board_ok(p_board jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_board is null
      or (jsonb_typeof(p_board) = 'object' and octet_length(p_board::text) <= 65536);
$$;

-- Kenyan mobile number -> 2547XXXXXXXX / 2541XXXXXXXX, or null.
create or replace function public._ke_msisdn(p text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  d text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
begin
  if d ~ '^0[17][0-9]{8}$' then return '254' || substr(d, 2); end if;
  if d ~ '^[17][0-9]{8}$' then return '254' || d; end if;
  if d ~ '^254[17][0-9]{8}$' then return d; end if;
  return null;
end;
$$;

-- Ledger content that must not change without a history entry.
create or replace function public._chama_ledger_changed(p_old jsonb, p_new jsonb)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select exists (
    select 1 from unnest(array['contributions', 'payouts', 'fines', 'loans', 'loanRepayments', 'members']) k
    where public._jarr(p_old -> k) is distinct from public._jarr(p_new -> k)
  ) or (p_old -> 'contributionAmount') is distinct from (p_new -> 'contributionAmount');
$$;

-- Returns null if p_new is an allowed successor of p_old for p_role, else the reason.
create or replace function public._chama_ledger_violation(p_old jsonb, p_new jsonb, p_role text)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_spec record;
  v_bad text;
begin
  -- Existing money rows: never removed, identity fields never changed.
  for v_spec in
    select * from (values
      ('contributions', array['memberId', 'amount', 'cycle', 'date', 'reversalOf']),
      ('payouts', array['memberId', 'amount', 'cycle', 'date', 'reversalOf']),
      ('fines', array['memberId', 'amount', 'date', 'reversalOf']),
      ('loans', array['memberId', 'principal', 'interestAmount', 'totalDue', 'issuedAt', 'reversalOf']),
      ('loanRepayments', array['loanId', 'memberId', 'amount', 'date', 'reversalOf'])
    ) as t (arr, keys)
  loop
    select o ->> 'id' into v_bad
      from jsonb_array_elements(public._jarr(p_old -> v_spec.arr)) o
      left join lateral (
        select n from jsonb_array_elements(public._jarr(p_new -> v_spec.arr)) n
        where n ->> 'id' = o ->> 'id' limit 1
      ) x on true
     where x.n is null
        or exists (select 1 from unnest(v_spec.keys) k where (o -> k) is distinct from (x.n -> k))
     limit 1;
    if v_bad is not null then
      return format('%s entry %s was changed or removed. Corrections must be new reversing entries.', v_spec.arr, v_bad);
    end if;
  end loop;

  -- Claims: claimed -> confirmed | rejected only. Confirmed/rejected are final.
  select o ->> 'id' into v_bad
    from jsonb_array_elements(public._jarr(p_old -> 'contributions')) o
    join jsonb_array_elements(public._jarr(p_new -> 'contributions')) n on n ->> 'id' = o ->> 'id'
   where coalesce(o ->> 'status', 'confirmed') <> coalesce(n ->> 'status', 'confirmed')
     and not (coalesce(o ->> 'status', 'confirmed') = 'claimed' and n ->> 'status' in ('confirmed', 'rejected'))
   limit 1;
  if v_bad is not null then
    return format('contribution %s changed status in a way that is not allowed', v_bad);
  end if;

  -- Members are never deleted (they leave).
  select o ->> 'id' into v_bad
    from jsonb_array_elements(public._jarr(p_old -> 'members')) o
   where not exists (
     select 1 from jsonb_array_elements(public._jarr(p_new -> 'members')) n where n ->> 'id' = o ->> 'id'
   )
   limit 1;
  if v_bad is not null then
    return format('member %s was deleted. Mark members as left instead.', v_bad);
  end if;

  if p_role = 'secretary' then
    if public._jarr(p_old -> 'payouts') is distinct from public._jarr(p_new -> 'payouts')
       or public._jarr(p_old -> 'fines') is distinct from public._jarr(p_new -> 'fines')
       or public._jarr(p_old -> 'loans') is distinct from public._jarr(p_new -> 'loans')
       or public._jarr(p_old -> 'loanRepayments') is distinct from public._jarr(p_new -> 'loanRepayments') then
      return 'secretaries cannot record payouts, fines, loans or repayments';
    end if;
    if exists (
      select 1 from jsonb_array_elements(public._jarr(p_new -> 'contributions')) n
      where coalesce(n ->> 'status', 'confirmed') <> 'claimed'
        and not exists (
          select 1 from jsonb_array_elements(public._jarr(p_old -> 'contributions')) o
          where o ->> 'id' = n ->> 'id' and coalesce(o ->> 'status', 'confirmed') = coalesce(n ->> 'status', 'confirmed')
        )
    ) then
      return 'secretaries can log claims but only a treasurer or chair can confirm or reject money';
    end if;
    if exists (
      select 1 from unnest(array['contributionAmount', 'mpesaTill', 'mpesaPaybill', 'mpesaAccountRef', 'paymentPartner', 'currency']) k
      where (p_old -> k) is distinct from (p_new -> k)
    ) then
      return 'secretaries cannot change the contribution amount or payment details';
    end if;
  end if;
  return null;
end;
$$;

-- Copy new history entries from the payload into chama_audit, checking that
-- stored entries are unchanged and new ones link to them. Returns error or null.
create or replace function public._chama_append_audit(
  p_code text,
  p_old jsonb,
  p_new jsonb,
  p_uid uuid,
  p_role text,
  p_rev bigint,
  p_label text
)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_log jsonb := public._jarr(p_new -> 'auditLog');
  v_len int := jsonb_array_length(public._jarr(p_new -> 'auditLog'));
  v_stored int;
  v_prev text;
  v_e jsonb;
  i int;
begin
  select count(*)::int, coalesce((array_agg(a.entry_hash order by a.seq desc))[1], '')
    into v_stored, v_prev
    from public.chama_audit a where a.share_code = p_code;

  if v_len < v_stored then
    return 'history entries were removed';
  end if;
  if exists (
    select 1 from public.chama_audit a
    where a.share_code = p_code and (v_log -> (a.seq - 1) ->> 'hash') is distinct from a.entry_hash
  ) then
    return 'history entries were changed';
  end if;
  if v_len - v_stored > 5000 then
    return 'too many new history entries in one push';
  end if;
  if v_len = v_stored and p_old is not null and public._chama_ledger_changed(p_old, p_new) then
    return 'ledger changes must be recorded in the history (update the app and try again)';
  end if;

  for i in v_stored .. v_len - 1 loop
    v_e := v_log -> i;
    if jsonb_typeof(v_e) <> 'object' or (v_e ->> 'seq') is distinct from (i + 1)::text then
      return format('history entry %s is out of sequence', i + 1);
    end if;
    if coalesce(v_e ->> 'prevHash', '') <> v_prev then
      return format('history entry %s does not link to the previous entry', i + 1);
    end if;
    if coalesce(v_e ->> 'hash', '') !~ '^[0-9a-f]{64}$' then
      return format('history entry %s has no valid hash', i + 1);
    end if;
    if p_role = 'secretary' and (v_e ->> 'action') not in (
      'member.add', 'member.update', 'member.leave', 'contribution.claim', 'cycle.advance', 'order.change', 'settings.update'
    ) then
      return format('secretaries cannot record "%s"', v_e ->> 'action');
    end if;
    insert into public.chama_audit (
      share_code, seq, entry_id, entry_hash, prev_hash, action, summary, pot_delta_cents,
      client_actor, client_at, actor_user_id, actor_role, actor_label, push_rev
    ) values (
      p_code, i + 1, left(coalesce(v_e ->> 'id', ''), 64), v_e ->> 'hash', v_prev,
      left(coalesce(v_e ->> 'action', ''), 40), left(coalesce(v_e ->> 'summary', ''), 300),
      case when jsonb_typeof(v_e -> 'potDeltaCents') = 'number' then (v_e ->> 'potDeltaCents')::numeric::bigint end,
      left(v_e ->> 'actor', 80), left(v_e ->> 'at', 40), p_uid, p_role, p_label, p_rev
    );
    v_prev := v_e ->> 'hash';
  end loop;
  return null;
end;
$$;

revoke all on function public._jarr(jsonb) from public, anon, authenticated;
revoke all on function public._chama_claimed(text) from public, anon, authenticated;
revoke all on function public._chama_role(text) from public, anon, authenticated;
revoke all on function public._caller_label(text) from public, anon, authenticated;
revoke all on function public._new_board_token() from public, anon, authenticated;
revoke all on function public._board_ok(jsonb) from public, anon, authenticated;
revoke all on function public._ke_msisdn(text) from public, anon, authenticated;
revoke all on function public._chama_ledger_changed(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public._chama_ledger_violation(jsonb, jsonb, text) from public, anon, authenticated;
revoke all on function public._chama_append_audit(text, jsonb, jsonb, uuid, text, bigint, text) from public, anon, authenticated;
revoke all on function public._chama_audit_immutable() from public, anon, authenticated;

-- ─── 5. Legacy share-code RPCs refuse protected groups ───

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
  if public._chama_claimed(p_code) then
    raise exception 'this group is protected: sign in with an invited account' using errcode = '42501';
  end if;
  return query
    select c.payload, c.rev, c.updated_at from public.cloud_chamas c where c.share_code = p_code;
end;
$$;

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
  if public._chama_claimed(p_code) then
    raise exception 'this group is protected: sign in with an invited account' using errcode = '42501';
  end if;
  select c.rev into v_rev from public.cloud_chamas c where c.share_code = p_code;
  return v_rev;
end;
$$;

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
  if public._chama_claimed(p_code) then
    raise exception 'this group is protected: sign in with an invited account' using errcode = '42501';
  end if;

  update public.cloud_chamas c
     set payload = p_payload, rev = c.rev + 1, updated_at = now()
   where c.share_code = p_code and c.rev = p_expected_rev
  returning c.rev into v_rev;

  if found then
    return query select true, v_rev;
  else
    select c.rev into v_rev from public.cloud_chamas c where c.share_code = p_code;
    return query select false, v_rev;
  end if;
end;
$$;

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
  if public._chama_claimed(p_code) then
    raise exception 'this group is protected: sign in with an invited account' using errcode = '42501';
  end if;

  update public.cloud_chamas c
     set payload = p_payload, rev = c.rev + 1, updated_at = now(), last_push_id = p_push_id
   where c.share_code = p_code and c.rev = p_expected_rev
  returning c.rev into v_rev;

  if found then
    return query select true, v_rev, false;
    return;
  end if;

  select c.rev, c.last_push_id into v_rev, v_last from public.cloud_chamas c where c.share_code = p_code;
  if v_last = p_push_id and v_rev = p_expected_rev + 1 then
    return query select true, v_rev, true;
  else
    return query select false, v_rev, false;
  end if;
end;
$$;

-- ─── 6. Accounts and roles ───

-- Turn an existing (share-code only) group into a protected one. The caller
-- becomes chair. From then on the share code alone gives no access.
create or replace function public.claim_chama(p_code text, p_display_name text default null)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_payload jsonb;
  v_err text;
begin
  if v_uid is null then
    raise exception 'sign in required' using errcode = '42501';
  end if;
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  select c.payload into v_payload from public.cloud_chamas c where c.share_code = p_code for update;
  if not found then
    raise exception 'no group found for that code' using errcode = 'P0002';
  end if;
  v_role := public._chama_role(p_code);
  if v_role is not null then
    return v_role;
  end if;
  if public._chama_claimed(p_code) then
    raise exception 'this group is already protected: ask its chair for an invite' using errcode = '42501';
  end if;

  insert into public.chama_memberships (share_code, user_id, role, display_name, created_by)
  values (p_code, v_uid, 'chair', public._caller_label(p_display_name), v_uid);
  update public.cloud_chamas c
     set board_token = coalesce(c.board_token, public._new_board_token())
   where c.share_code = p_code;
  -- Keep the history recorded so far (actor = whoever recorded it on the device).
  v_err := public._chama_append_audit(p_code, null, v_payload, null, 'before-protection', null, 'recorded before the group was protected');
  if v_err is not null then
    raise exception 'cannot protect this group: %', v_err using errcode = '23514';
  end if;
  return 'chair';
end;
$$;

-- Create a new protected group (signed-in first push). Idempotent per push id.
create or replace function public.create_chama_v3(
  p_code text,
  p_payload jsonb,
  p_push_id uuid,
  p_board jsonb default null,
  p_display_name text default null
)
returns table (ok boolean, rev bigint, replay boolean)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_rev bigint;
  v_last uuid;
  v_err text;
  v_label text := public._caller_label(p_display_name);
begin
  if v_uid is null then
    raise exception 'sign in required' using errcode = '42501';
  end if;
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  if not public._cloud_chama_payload_ok(p_payload) then
    raise exception 'payload must be a JSON object of at most 1 MiB' using errcode = '22023';
  end if;
  if p_push_id is null then
    raise exception 'push id required' using errcode = '22023';
  end if;
  if not public._board_ok(p_board) then
    raise exception 'board must be a JSON object of at most 64 KiB' using errcode = '22023';
  end if;

  insert into public.cloud_chamas (share_code, payload, rev, updated_at, last_push_id, board, board_token)
  values (p_code, p_payload, 1, now(), p_push_id, p_board, public._new_board_token())
  on conflict (share_code) do nothing
  returning cloud_chamas.rev into v_rev;

  if found then
    insert into public.chama_memberships (share_code, user_id, role, display_name, created_by)
    values (p_code, v_uid, 'chair', v_label, v_uid);
    v_err := public._chama_append_audit(p_code, null, p_payload, v_uid, 'chair', 1, v_label);
    if v_err is not null then
      raise exception '%', v_err using errcode = '23514';
    end if;
    return query select true, v_rev, false;
    return;
  end if;

  select c.rev, c.last_push_id into v_rev, v_last from public.cloud_chamas c where c.share_code = p_code;
  if v_last = p_push_id and v_rev = 1 and public._chama_role(p_code) = 'chair' then
    return query select true, v_rev, true;
  else
    return query select false, v_rev, false;
  end if;
end;
$$;

create or replace function public.get_chama_v3(p_code text)
returns table (payload jsonb, rev bigint, updated_at timestamptz, role text, member_ref text, board_token text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text;
begin
  if auth.uid() is null then
    raise exception 'sign in required' using errcode = '42501';
  end if;
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  v_role := public._chama_role(p_code);
  if v_role is null then
    if public._chama_claimed(p_code) then
      raise exception 'you are not a member of this group' using errcode = '42501';
    end if;
    -- Unprotected group: tell the caller so it can offer to protect it.
    raise exception 'this group is not protected yet' using errcode = 'P0001', hint = 'unclaimed';
  end if;
  return query
    select c.payload, c.rev, c.updated_at, m.role, m.member_ref, c.board_token
      from public.cloud_chamas c
      join public.chama_memberships m on m.share_code = c.share_code and m.user_id = auth.uid()
     where c.share_code = p_code;
end;
$$;

create or replace function public.get_chama_rev_v3(p_code text)
returns bigint
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_rev bigint;
begin
  if public._chama_role(p_code) is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  select c.rev into v_rev from public.cloud_chamas c where c.share_code = p_code;
  return v_rev;
end;
$$;

-- Atomic, idempotent, validated update for protected groups.
create or replace function public.put_chama_v3(
  p_code text,
  p_expected_rev bigint,
  p_payload jsonb,
  p_push_id uuid,
  p_board jsonb default null
)
returns table (ok boolean, rev bigint, replay boolean)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_role text;
  v_label text;
  v_row public.cloud_chamas%rowtype;
  v_err text;
  v_rev bigint;
begin
  if v_uid is null then
    raise exception 'sign in required' using errcode = '42501';
  end if;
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
  if not public._board_ok(p_board) then
    raise exception 'board must be a JSON object of at most 64 KiB' using errcode = '22023';
  end if;

  select m.role, m.display_name into v_role, v_label
    from public.chama_memberships m where m.share_code = p_code and m.user_id = v_uid;
  if v_role is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  if v_role = 'member' then
    raise exception 'members have read-only access' using errcode = '42501';
  end if;

  select * into v_row from public.cloud_chamas c where c.share_code = p_code for update;
  if not found then
    return query select false, null::bigint, false;
    return;
  end if;
  if v_row.rev <> p_expected_rev then
    if v_row.last_push_id = p_push_id and v_row.rev = p_expected_rev + 1 then
      return query select true, v_row.rev, true;
    else
      return query select false, v_row.rev, false;
    end if;
    return;
  end if;

  v_err := public._chama_ledger_violation(v_row.payload, p_payload, v_role);
  if v_err is null then
    v_err := public._chama_append_audit(p_code, v_row.payload, p_payload, v_uid, v_role, p_expected_rev + 1, v_label);
  end if;
  if v_err is not null then
    raise exception '%', v_err using errcode = '23514';
  end if;

  update public.cloud_chamas c
     set payload = p_payload,
         rev = c.rev + 1,
         updated_at = now(),
         last_push_id = p_push_id,
         board = coalesce(p_board, c.board)
   where c.share_code = p_code
  returning c.rev into v_rev;
  return query select true, v_rev, false;
end;
$$;

-- Groups the signed-in user belongs to (for a new phone).
create or replace function public.my_chamas()
returns table (share_code text, role text, name text, updated_at timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select m.share_code, m.role, left(c.payload ->> 'name', 120), c.updated_at
    from public.chama_memberships m
    join public.cloud_chamas c on c.share_code = m.share_code
   where m.user_id = auth.uid()
   order by c.updated_at desc;
$$;

create or replace function public.list_chama_memberships(p_code text)
returns table (user_id uuid, role text, display_name text, member_ref text, created_at timestamptz, is_me boolean)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if public._chama_role(p_code) is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  return query
    select m.user_id, m.role, m.display_name, m.member_ref, m.created_at, m.user_id = auth.uid()
      from public.chama_memberships m
     where m.share_code = p_code
     order by case m.role when 'chair' then 0 when 'treasurer' then 1 when 'secretary' then 2 else 3 end, m.created_at;
end;
$$;

-- Returns the invite token ONCE (only its hash is stored).
create or replace function public.create_chama_invite(
  p_code text,
  p_role text,
  p_member_ref text default null,
  p_ttl_hours integer default 72
)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_role text := public._chama_role(p_code);
  v_token text;
begin
  if v_role is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  if p_role not in ('chair', 'treasurer', 'secretary', 'member') then
    raise exception 'unknown role' using errcode = '22023';
  end if;
  if not (v_role = 'chair' or (v_role = 'treasurer' and p_role in ('secretary', 'member'))) then
    raise exception 'your role cannot invite a %', p_role using errcode = '42501';
  end if;
  if p_ttl_hours is null or p_ttl_hours < 1 or p_ttl_hours > 24 * 14 then
    raise exception 'invite lifetime must be 1 hour to 14 days' using errcode = '22023';
  end if;
  if (select count(*) from public.chama_invites i
       where i.share_code = p_code and i.used_at is null and i.expires_at > now()) >= 50 then
    raise exception 'too many open invites; wait for some to be used or expire' using errcode = '54000';
  end if;
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.chama_invites (token_hash, share_code, role, member_ref, created_by, expires_at)
  values (sha256(convert_to(v_token, 'UTF8')), p_code, p_role, nullif(btrim(p_member_ref), ''), v_uid,
          now() + make_interval(hours => p_ttl_hours));
  return v_token;
end;
$$;

create or replace function public.accept_chama_invite(p_token text, p_display_name text default null)
returns table (share_code text, role text)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_inv public.chama_invites%rowtype;
begin
  if v_uid is null then
    raise exception 'sign in required' using errcode = '42501';
  end if;
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid invite link' using errcode = '22023';
  end if;
  select * into v_inv from public.chama_invites i
   where i.token_hash = sha256(convert_to(p_token, 'UTF8')) for update;
  if found and exists (
    select 1 from public.chama_memberships m where m.share_code = v_inv.share_code and m.user_id = v_uid
  ) then
    raise exception 'you are already a member of this group' using errcode = '23505';
  end if;
  if not found or v_inv.used_at is not null or v_inv.expires_at <= now() then
    raise exception 'this invite link is invalid, used or expired: ask for a new one' using errcode = '42501';
  end if;
  insert into public.chama_memberships (share_code, user_id, role, member_ref, display_name, created_by)
  values (v_inv.share_code, v_uid, v_inv.role, v_inv.member_ref, public._caller_label(p_display_name), v_inv.created_by);
  update public.chama_invites i set used_by = v_uid, used_at = now() where i.token_hash = v_inv.token_hash;
  return query select v_inv.share_code, v_inv.role;
end;
$$;

create or replace function public.set_chama_role(p_code text, p_user_id uuid, p_role text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_target text;
begin
  if public._chama_role(p_code) is distinct from 'chair' then
    raise exception 'only the chair can change roles' using errcode = '42501';
  end if;
  if p_role not in ('chair', 'treasurer', 'secretary', 'member') then
    raise exception 'unknown role' using errcode = '22023';
  end if;
  select m.role into v_target from public.chama_memberships m
   where m.share_code = p_code and m.user_id = p_user_id for update;
  if v_target is null then
    raise exception 'that person is not a member of this group' using errcode = 'P0002';
  end if;
  if v_target = 'chair' and p_role <> 'chair'
     and (select count(*) from public.chama_memberships m where m.share_code = p_code and m.role = 'chair') <= 1 then
    raise exception 'the group needs at least one chair: make someone else chair first' using errcode = '23514';
  end if;
  update public.chama_memberships m set role = p_role where m.share_code = p_code and m.user_id = p_user_id;
end;
$$;

-- Chair removes someone, or anyone removes themselves.
create or replace function public.remove_chama_membership(p_code text, p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_target text;
begin
  if p_user_id is distinct from auth.uid() and public._chama_role(p_code) is distinct from 'chair' then
    raise exception 'only the chair can remove other people' using errcode = '42501';
  end if;
  select m.role into v_target from public.chama_memberships m
   where m.share_code = p_code and m.user_id = p_user_id for update;
  if v_target is null then
    return;
  end if;
  if v_target = 'chair'
     and (select count(*) from public.chama_memberships m where m.share_code = p_code and m.role = 'chair') <= 1 then
    raise exception 'the group needs at least one chair: make someone else chair first' using errcode = '23514';
  end if;
  delete from public.chama_memberships m where m.share_code = p_code and m.user_id = p_user_id;
end;
$$;

create or replace function public.link_chama_member(p_code text, p_user_id uuid, p_member_ref text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  if public._chama_role(p_code) not in ('chair', 'treasurer') then
    raise exception 'only the chair or treasurer can link accounts to members' using errcode = '42501';
  end if;
  update public.chama_memberships m set member_ref = nullif(btrim(p_member_ref), '')
   where m.share_code = p_code and m.user_id = p_user_id;
end;
$$;

-- Server-recorded history, newest first.
create or replace function public.chama_audit_log(p_code text, p_before_seq integer default null, p_limit integer default 100)
returns table (
  seq integer, action text, summary text, pot_delta_cents bigint, client_actor text, client_at text,
  actor_label text, actor_role text, received_at timestamptz, entry_hash text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if public._chama_role(p_code) is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  return query
    select a.seq, a.action, a.summary, a.pot_delta_cents, a.client_actor, a.client_at,
           a.actor_label, a.actor_role, a.received_at, a.entry_hash
      from public.chama_audit a
     where a.share_code = p_code and (p_before_seq is null or a.seq < p_before_seq)
     order by a.seq desc
     limit least(greatest(coalesce(p_limit, 100), 1), 500);
end;
$$;

-- ─── 7. Public board (no credential in the link) ───

create or replace function public.get_public_board(p_token text)
returns table (board jsonb, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if p_token is null or p_token !~ '^[0-9a-f]{32}$' then
    raise exception 'invalid board link' using errcode = '22023';
  end if;
  return query
    select c.board, c.updated_at from public.cloud_chamas c
     where c.board_token = p_token and c.board is not null;
end;
$$;

create or replace function public.rotate_board_token(p_code text)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_token text := public._new_board_token();
begin
  if public._chama_role(p_code) not in ('chair', 'treasurer') then
    raise exception 'only the chair or treasurer can change the board link' using errcode = '42501';
  end if;
  update public.cloud_chamas c set board_token = v_token where c.share_code = p_code;
  return v_token;
end;
$$;

-- ─── 8. M-Pesa STK ───

-- May this caller send an STK prompt to this phone for this group? 'ok' or a reason.
-- Protected groups: officers may prompt any active member's phone, members only their own.
-- Unprotected groups: the share code and a member phone are enough (previous behaviour).
create or replace function public.stk_authorize(p_code text, p_msisdn text)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_payload jsonb;
  v_role text;
  v_ref text;
  v_phone text := public._ke_msisdn(p_msisdn);
begin
  if not public._cloud_chama_code_ok(p_code) then
    return 'invalid share code';
  end if;
  if v_phone is null then
    return 'invalid phone';
  end if;
  select c.payload into v_payload from public.cloud_chamas c where c.share_code = p_code;
  if not found then
    return 'unknown group';
  end if;
  if public._chama_claimed(p_code) then
    if auth.uid() is null then
      return 'sign in required';
    end if;
    select m.role, m.member_ref into v_role, v_ref
      from public.chama_memberships m where m.share_code = p_code and m.user_id = auth.uid();
    if v_role is null then
      return 'not a member of this group';
    end if;
  end if;
  if not exists (
    select 1 from jsonb_array_elements(public._jarr(v_payload -> 'members')) m
     where m ->> 'leftAt' is null
       and public._ke_msisdn(m ->> 'phone') = v_phone
       and (v_role is distinct from 'member' or m ->> 'id' = v_ref)
  ) then
    return case when v_role = 'member' then 'members can only send a prompt to their own phone'
                else 'phone is not an active member of this group' end;
  end if;
  return 'ok';
end;
$$;

-- Server (service role) records a prompt that Daraja accepted.
create or replace function public.record_stk_request(
  p_checkout_request_id text,
  p_merchant_request_id text,
  p_code text,
  p_msisdn text,
  p_amount integer,
  p_requested_by uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_phone text := public._ke_msisdn(p_msisdn);
  v_ref text;
begin
  select m ->> 'id' into v_ref
    from public.cloud_chamas c, jsonb_array_elements(public._jarr(c.payload -> 'members')) m
   where c.share_code = p_code and public._ke_msisdn(m ->> 'phone') = v_phone
   limit 1;
  insert into public.mpesa_stk_requests
    (checkout_request_id, merchant_request_id, share_code, member_ref, amount, phone_last3, requested_by)
  values (left(p_checkout_request_id, 64), left(p_merchant_request_id, 64), p_code, v_ref, p_amount,
          right(v_phone, 3), p_requested_by)
  on conflict (checkout_request_id) do nothing;
end;
$$;

-- Server (service role) records the Daraja callback. First result wins.
create or replace function public.record_stk_result(
  p_checkout_request_id text,
  p_result_code integer,
  p_result_desc text,
  p_receipt text,
  p_paid_amount numeric
)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  update public.mpesa_stk_requests r
     set status = case when p_result_code = 0 then 'success' else 'failed' end,
         result_code = p_result_code,
         result_desc = left(p_result_desc, 200),
         mpesa_receipt = case when p_result_code = 0 then left(upper(regexp_replace(coalesce(p_receipt, ''), '[^A-Za-z0-9]', '', 'g')), 20) end,
         paid_amount = case when p_result_code = 0 then p_paid_amount end,
         updated_at = now()
   where r.checkout_request_id = p_checkout_request_id and r.status = 'pending';
  return found;
end;
$$;

create or replace function public.get_stk_status(p_code text, p_checkout_request_id text)
returns table (status text, result_desc text, mpesa_receipt text, amount integer, paid_amount numeric, member_ref text, updated_at timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public._cloud_chama_code_ok(p_code) then
    raise exception 'invalid share code' using errcode = '22023';
  end if;
  if public._chama_claimed(p_code) and public._chama_role(p_code) is null then
    raise exception 'you are not a member of this group' using errcode = '42501';
  end if;
  return query
    select r.status, r.result_desc, r.mpesa_receipt, r.amount, r.paid_amount, r.member_ref, r.updated_at
      from public.mpesa_stk_requests r
     where r.share_code = p_code and r.checkout_request_id = p_checkout_request_id;
end;
$$;

-- ─── 9. Grants ───

revoke all on function public.claim_chama(text, text) from public;
revoke all on function public.create_chama_v3(text, jsonb, uuid, jsonb, text) from public;
revoke all on function public.get_chama_v3(text) from public;
revoke all on function public.get_chama_rev_v3(text) from public;
revoke all on function public.put_chama_v3(text, bigint, jsonb, uuid, jsonb) from public;
revoke all on function public.my_chamas() from public;
revoke all on function public.list_chama_memberships(text) from public;
revoke all on function public.create_chama_invite(text, text, text, integer) from public;
revoke all on function public.accept_chama_invite(text, text) from public;
revoke all on function public.set_chama_role(text, uuid, text) from public;
revoke all on function public.remove_chama_membership(text, uuid) from public;
revoke all on function public.link_chama_member(text, uuid, text) from public;
revoke all on function public.chama_audit_log(text, integer, integer) from public;
revoke all on function public.get_public_board(text) from public;
revoke all on function public.rotate_board_token(text) from public;
revoke all on function public.stk_authorize(text, text) from public;
revoke all on function public.record_stk_request(text, text, text, text, integer, uuid) from public, anon, authenticated;
revoke all on function public.record_stk_result(text, integer, text, text, numeric) from public, anon, authenticated;
revoke all on function public.get_stk_status(text, text) from public;

-- Signed-in only.
grant execute on function public.claim_chama(text, text) to authenticated;
grant execute on function public.create_chama_v3(text, jsonb, uuid, jsonb, text) to authenticated;
grant execute on function public.get_chama_v3(text) to authenticated;
grant execute on function public.get_chama_rev_v3(text) to authenticated;
grant execute on function public.put_chama_v3(text, bigint, jsonb, uuid, jsonb) to authenticated;
grant execute on function public.my_chamas() to authenticated;
grant execute on function public.list_chama_memberships(text) to authenticated;
grant execute on function public.create_chama_invite(text, text, text, integer) to authenticated;
grant execute on function public.accept_chama_invite(text, text) to authenticated;
grant execute on function public.set_chama_role(text, uuid, text) to authenticated;
grant execute on function public.remove_chama_membership(text, uuid) to authenticated;
grant execute on function public.link_chama_member(text, uuid, text) to authenticated;
grant execute on function public.chama_audit_log(text, integer, integer) to authenticated;
grant execute on function public.rotate_board_token(text) to authenticated;
-- Anyone (public board, STK checks for unprotected groups).
grant execute on function public.get_public_board(text) to anon, authenticated;
grant execute on function public.stk_authorize(text, text) to anon, authenticated;
grant execute on function public.get_stk_status(text, text) to anon, authenticated;
-- Vercel functions with the service role key only.
grant execute on function public.record_stk_request(text, text, text, text, integer, uuid) to service_role;
grant execute on function public.record_stk_result(text, integer, text, text, numeric) to service_role;

commit;
