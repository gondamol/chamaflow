-- Assertions for 20261220000000_accounts_roles_audit.sql.
-- Run with scripts/test-db.sh (disposable Postgres; auth.uid()/auth.jwt() are stand-ins).
\set ON_ERROR_STOP on

reset role;

-- Test helpers (session-local).
create function pg_temp.login(p_uid text, p_email text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_uid, false),
         set_config('request.jwt.claims', case when p_uid = '' then '' else json_build_object('email', p_email)::text end, false);
$$;
create function pg_temp.expect_error(p_sql text, p_like text) returns void language plpgsql as $$
declare
  v_failed boolean := false;
begin
  begin
    execute p_sql;
  exception when others then
    v_failed := true;
    if sqlerrm not like p_like then
      raise exception 'wrong error for [%]: got "%", want like "%"', p_sql, sqlerrm, p_like;
    end if;
  end;
  if not v_failed then
    raise exception 'expected an error like "%" from [%]', p_like, p_sql;
  end if;
end;
$$;
do $$ begin
  execute format('grant usage on schema %I to anon, authenticated, service_role', (select nspname from pg_namespace where oid = pg_my_temp_schema()));
end $$;

-- A legacy (share-code only) group with two history entries and one contribution.
create temp table fx (k text primary key, v jsonb);
grant select, insert on fx to anon, authenticated, service_role;
insert into fx values ('base', $j${
  "name": "Umoja", "contributionAmount": 2000, "mpesaTill": "",
  "members": [
    {"id": "m1", "name": "Amina", "phone": "0712000001"},
    {"id": "m2", "name": "James", "phone": "0712000002"},
    {"id": "m3", "name": "Grace", "phone": "0712000003"}
  ],
  "contributions": [{"id": "c1", "memberId": "m1", "amount": 2000, "cycle": 1, "date": "2026-12-01", "status": "confirmed"}],
  "payouts": [], "fines": [], "loans": [], "loanRepayments": [],
  "auditLog": [
    {"id": "a1", "seq": 1, "action": "ledger.genesis", "summary": "start", "prevHash": "", "hash": "1111111111111111111111111111111111111111111111111111111111111111"},
    {"id": "a2", "seq": 2, "action": "contribution.record", "summary": "c1", "potDeltaCents": 200000, "prevHash": "1111111111111111111111111111111111111111111111111111111111111111", "hash": "2222222222222222222222222222222222222222222222222222222222222222"}
  ]
}$j$);

-- Build payload = base + extra rows + extra audit entries (linked after entry 2).
create function pg_temp.next_payload(p_base jsonb, p_arr text, p_row jsonb, p_actions text[]) returns jsonb language plpgsql as $$
declare
  v jsonb := p_base;
  v_log jsonb := coalesce(p_base -> 'auditLog', '[]');
  v_prev text := coalesce(v_log -> (jsonb_array_length(v_log) - 1) ->> 'hash', '');
  v_hash text;
  a text;
begin
  if p_arr is not null then
    v := jsonb_set(v, array[p_arr], (v -> p_arr) || jsonb_build_array(p_row));
  end if;
  foreach a in array coalesce(p_actions, '{}') loop
    v_hash := encode(sha256(convert_to(v_prev || a, 'UTF8')), 'hex');
    v_log := v_log || jsonb_build_array(jsonb_build_object(
      'id', 'x' || left(v_hash, 6), 'seq', jsonb_array_length(v_log) + 1, 'action', a, 'summary', a,
      'actor', 'device', 'prevHash', v_prev, 'hash', v_hash));
    v_prev := v_hash;
  end loop;
  return jsonb_set(v, '{auditLog}', v_log);
end;
$$;

-- Users
-- chair   aaaaaaaa-0000-0000-0000-000000000001
-- treas   aaaaaaaa-0000-0000-0000-000000000002
-- member  aaaaaaaa-0000-0000-0000-000000000003
-- sec     aaaaaaaa-0000-0000-0000-000000000004
-- outsider aaaaaaaa-0000-0000-0000-000000000005

-- 1. Legacy flow still works before protection.
select pg_temp.login('', '');
set role anon;
do $$
declare r record;
begin
  select * into r from create_chama_v2('UMJAHK23', (select v from fx where k = 'base'), '90000000-0000-0000-0000-000000000001');
  assert r.ok and r.rev = 1, 'legacy create';
  select * into r from get_chama('UMJAHK23');
  assert r.rev = 1, 'legacy read';
  assert stk_authorize('UMJAHK23', '254712000002') = 'ok', 'legacy stk ok for member phone';
  assert stk_authorize('UMJAHK23', '0799999999') like 'phone is not%', 'legacy stk refuses non-member';
end $$;
select pg_temp.expect_error($$select claim_chama('UMJAHK23')$$, 'permission denied%');
select pg_temp.expect_error($$select * from chama_memberships$$, 'permission denied%');
select pg_temp.expect_error($$select * from chama_audit$$, 'permission denied%');
select pg_temp.expect_error($$select create_chama_invite('UMJAHK23', 'member')$$, 'permission denied%');
reset role;

-- 2. Chair protects the group.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000001', 'chair@example.com');
set role authenticated;
do $$
declare r record;
begin
  assert claim_chama('UMJAHK23') = 'chair', 'claim';
  assert claim_chama('UMJAHK23') = 'chair', 'claim is idempotent for the chair';
  select * into r from get_chama_v3('UMJAHK23');
  assert r.role = 'chair' and r.rev = 1 and r.board_token ~ '^[0-9a-f]{32}$', 'v3 read';
  assert (select count(*) from chama_audit where share_code = 'UMJAHK23') = 2, 'history imported at claim';
  assert (select actor_label from chama_audit where share_code = 'UMJAHK23' and seq = 1) = 'recorded before the group was protected', 'import label';
end $$;
reset role;

-- 3. Share code alone no longer works; another account cannot claim.
select pg_temp.login('', '');
set role anon;
select pg_temp.expect_error($$select * from get_chama('UMJAHK23')$$, '%protected%');
select pg_temp.expect_error($$select get_chama_rev('UMJAHK23')$$, '%protected%');
select pg_temp.expect_error($$select * from put_chama('UMJAHK23', 1, '{}')$$, '%protected%');
select pg_temp.expect_error($$select * from put_chama_v2('UMJAHK23', 1, '{}', '90000000-0000-0000-0000-000000000002')$$, '%protected%');
select pg_temp.expect_error($$select * from get_chama_v3('UMJAHK23')$$, 'permission denied%');
do $$ begin assert stk_authorize('UMJAHK23', '254712000002') = 'sign in required', 'stk needs sign-in once protected'; end $$;
reset role;
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000005', 'outsider@example.com');
set role authenticated;
select pg_temp.expect_error($$select claim_chama('UMJAHK23')$$, '%already protected%');
select pg_temp.expect_error($$select * from get_chama_v3('UMJAHK23')$$, '%not a member%');
select pg_temp.expect_error($$select * from list_chama_memberships('UMJAHK23')$$, '%not a member%');
select pg_temp.expect_error($$select * from chama_audit_log('UMJAHK23')$$, '%not a member%');
select pg_temp.expect_error($$select create_chama_invite('UMJAHK23', 'member')$$, '%not a member%');
do $$
begin
  assert (select count(*) from chama_audit) = 0, 'RLS hides other groups history';
  assert (select count(*) from chama_memberships) = 0, 'RLS hides other memberships';
  assert stk_authorize('UMJAHK23', '254712000002') = 'not a member of this group', 'stk outsider';
end $$;
select pg_temp.expect_error($$insert into chama_audit (share_code, seq, entry_id, entry_hash, prev_hash, action, summary) values ('UMJAHK23', 99, 'x', 'x', 'x', 'x', 'x')$$, 'permission denied%');
select pg_temp.expect_error($$update chama_memberships set role = 'chair'$$, 'permission denied%');
reset role;

-- 4. Chair writes: valid change accepted and recorded with the server identity.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000001', 'chair@example.com');
set role authenticated;
do $$
declare
  r record;
  p jsonb := pg_temp.next_payload((select v from fx where k = 'base'), 'contributions',
    '{"id": "c2", "memberId": "m2", "amount": 2000, "cycle": 1, "date": "2026-12-02", "status": "claimed"}', array['contribution.claim']);
begin
  select * into r from put_chama_v3('UMJAHK23', 1, p, '90000000-0000-0000-0000-000000000003', '{"v": 1, "name": "Umoja"}');
  assert r.ok and r.rev = 2 and not r.replay, 'chair put';
  select * into r from put_chama_v3('UMJAHK23', 1, p, '90000000-0000-0000-0000-000000000003', null);
  assert r.ok and r.rev = 2 and r.replay, 'lost-ack replay';
  select * into r from put_chama_v3('UMJAHK23', 1, p, '90000000-0000-0000-0000-000000000004', null);
  assert not r.ok and r.rev = 2, 'stale write is a conflict';
  select * into r from chama_audit_log('UMJAHK23') limit 1;
  assert r.seq = 3 and r.actor_label = 'chair@example.com' and r.actor_role = 'chair' and r.action = 'contribution.claim', 'server history row';
  insert into fx values ('rev2', p);
end $$;

-- 5. History and ledger rules enforced by the database.
do $$
declare
  p2 jsonb := (select v from fx where k = 'rev2');
begin
  -- edit an existing amount
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p2, '{contributions,0,amount}', '5000'), null, null, array['x.edit'])), '%changed or removed%');
  -- remove a contribution
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p2, '{contributions}', '[]'), null, null, array['x.del'])), '%changed or removed%');
  -- un-confirm money
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p2, '{contributions,0,status}', '"claimed"'), null, null, array['x'])), '%status%');
  -- delete a member
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p2, '{members}', (p2 -> 'members') - 2), null, null, array['x'])), '%Mark members as left%');
  -- ledger change with no history entry
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(p2, 'payouts', '{"id": "p1", "memberId": "m1", "amount": 100, "cycle": 1, "date": "2026-12-03"}', null)), '%recorded in the history%');
  -- rewrite an old history entry
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    jsonb_set(p2, '{auditLog,1,hash}', to_jsonb(repeat('9', 64)))), 'history entries were changed');
  -- drop history entries
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    jsonb_set(p2, '{auditLog}', '[]')), 'history entries were removed');
  -- new entry that does not link to the chain
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 2, %L, gen_random_uuid())$q$,
    jsonb_set(p2, '{auditLog}', (p2 -> 'auditLog') || jsonb_build_array(jsonb_build_object('id', 'z', 'seq', 4, 'action', 'x', 'summary', 'x', 'prevHash', repeat('0', 64), 'hash', repeat('a', 64))))),
    '%does not link%');
  -- a correction is a new row: accepted
  perform * from put_chama_v3('UMJAHK23', 2,
    pg_temp.next_payload(p2, 'contributions', '{"id": "c1r", "memberId": "m1", "amount": -2000, "cycle": 1, "date": "2026-12-03", "status": "confirmed", "reversalOf": "c1"}', array['contribution.reverse']),
    gen_random_uuid());
  assert (select rev from get_chama_v3('UMJAHK23')) = 3, 'correction accepted';
end $$;
reset role;

-- 6. Invites and roles.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000001', 'chair@example.com');
set role authenticated;
do $$
begin
  insert into fx values ('inv_treas', to_jsonb(create_chama_invite('UMJAHK23', 'treasurer')));
  insert into fx values ('inv_member', to_jsonb(create_chama_invite('UMJAHK23', 'member', 'm3')));
  insert into fx values ('inv_sec', to_jsonb(create_chama_invite('UMJAHK23', 'secretary')));
  insert into fx values ('inv_old', to_jsonb(create_chama_invite('UMJAHK23', 'member', null, 1)));
  assert (select v #>> '{}' from fx where k = 'inv_treas') ~ '^[0-9a-f]{64}$', 'invite token format';
end $$;
select pg_temp.expect_error($$select * from chama_invites$$, 'permission denied%');
select pg_temp.expect_error($$select create_chama_invite('UMJAHK23', 'boss')$$, 'unknown role');
reset role;
-- tokens are stored only as hashes
do $$ begin
  assert (select count(*) from chama_invites) = 4, 'four invites';
  assert not exists (select 1 from chama_invites i join fx on encode(i.token_hash, 'hex') = fx.v #>> '{}'), 'plaintext token not stored';
  update chama_invites set expires_at = now() - interval '1 minute'
   where token_hash = sha256(convert_to((select v #>> '{}' from fx where k = 'inv_old'), 'UTF8'));
end $$;

select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000002', 'treasurer@example.com');
set role authenticated;
do $$
declare r record;
begin
  select * into r from accept_chama_invite((select v #>> '{}' from fx where k = 'inv_treas'), 'Mary T');
  assert r.share_code = 'UMJAHK23' and r.role = 'treasurer', 'accept';
  assert (select count(*) from chama_memberships) = 1, 'RLS: sees own membership';
  assert (select count(*) from list_chama_memberships('UMJAHK23')) = 2, 'lists group';
  assert (select display_name from list_chama_memberships('UMJAHK23') where is_me) = 'Mary T (treasurer@example.com)', 'label carries the verified email';
  assert (select count(*) from chama_audit) = 4, 'RLS: members read group history';
  assert length(create_chama_invite('UMJAHK23', 'member')) = 64, 'treasurer may invite members';
end $$;
select pg_temp.expect_error($$select * from accept_chama_invite((select v #>> '{}' from fx where k = 'inv_treas'))$$, '%already a member%');
select pg_temp.expect_error($$select create_chama_invite('UMJAHK23', 'chair')$$, '%cannot invite%');
select pg_temp.expect_error($$select set_chama_role('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000002', 'chair')$$, '%only the chair%');
select pg_temp.expect_error($$select remove_chama_membership('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000001')$$, '%only the chair%');
reset role;

select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000005', 'outsider@example.com');
set role authenticated;
select pg_temp.expect_error($$select * from accept_chama_invite((select v #>> '{}' from fx where k = 'inv_treas'))$$, '%invalid, used or expired%');
select pg_temp.expect_error($$select * from accept_chama_invite((select v #>> '{}' from fx where k = 'inv_old'))$$, '%invalid, used or expired%');
select pg_temp.expect_error($$select * from accept_chama_invite('nope')$$, 'invalid invite link');
reset role;

-- 7. Member: read-only, STK only to own phone.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000003', 'grace@example.com');
set role authenticated;
do $$
declare r record;
begin
  perform accept_chama_invite((select v #>> '{}' from fx where k = 'inv_member'));
  select * into r from get_chama_v3('UMJAHK23');
  assert r.role = 'member' and r.member_ref = 'm3' and r.rev = 3, 'member reads';
  assert stk_authorize('UMJAHK23', '0712000003') = 'ok', 'member: own phone';
  assert stk_authorize('UMJAHK23', '0712000001') like 'members can only%', 'member: not others';
end $$;
select pg_temp.expect_error($$select * from put_chama_v3('UMJAHK23', 3, (select payload from get_chama_v3('UMJAHK23')), gen_random_uuid())$$, '%read-only%');
reset role;

-- 8. Secretary limits are enforced on the data.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000004', 'sec@example.com');
set role authenticated;
do $$
declare
  r record;
  p3 jsonb;
begin
  perform accept_chama_invite((select v #>> '{}' from fx where k = 'inv_sec'));
  select payload into p3 from get_chama_v3('UMJAHK23');
  -- may log a claim
  select * into r from put_chama_v3('UMJAHK23', 3,
    pg_temp.next_payload(p3, 'contributions', '{"id": "c3", "memberId": "m3", "amount": 2000, "cycle": 1, "date": "2026-12-04", "status": "claimed"}', array['contribution.claim']),
    gen_random_uuid());
  assert r.ok and r.rev = 4, 'secretary logs a claim';
  select payload into p3 from get_chama_v3('UMJAHK23');
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 4, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(p3, 'contributions', '{"id": "c4", "memberId": "m3", "amount": 2000, "cycle": 1, "date": "2026-12-04", "status": "confirmed"}', array['contribution.record'])),
    '%only a treasurer or chair%');
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 4, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p3, '{contributions,1,status}', '"confirmed"'), null, null, array['contribution.claim'])),
    '%only a treasurer or chair%');
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 4, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(p3, 'payouts', '{"id": "p9", "memberId": "m1", "amount": 1, "cycle": 1, "date": "2026-12-04"}', array['payout.record'])),
    '%cannot record payouts%');
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 4, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(jsonb_set(p3, '{contributionAmount}', '1'), null, null, array['settings.update'])),
    '%contribution amount%');
  perform pg_temp.expect_error(format($q$select * from put_chama_v3('UMJAHK23', 4, %L, gen_random_uuid())$q$,
    pg_temp.next_payload(p3, null, null, array['payout.record'])),
    '%cannot record "payout.record"%');
end $$;
reset role;

-- 9. Role management, public board, my groups.
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000001', 'chair@example.com');
set role authenticated;
select pg_temp.expect_error($$select set_chama_role('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000001', 'member')$$, '%at least one chair%');
select pg_temp.expect_error($$select remove_chama_membership('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000001')$$, '%at least one chair%');
do $$
declare
  v_old text;
  v_new text;
  r record;
begin
  perform set_chama_role('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000002', 'chair');
  perform set_chama_role('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000002', 'treasurer');
  perform remove_chama_membership('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000004');
  assert (select count(*) from list_chama_memberships('UMJAHK23')) = 3, 'secretary removed';
  perform link_chama_member('UMJAHK23', 'aaaaaaaa-0000-0000-0000-000000000002', 'm2');

  select board_token into v_old from get_chama_v3('UMJAHK23');
  select * into r from get_public_board(v_old);
  assert r.board = '{"v": 1, "name": "Umoja"}'::jsonb, 'public board served by token';
  v_new := rotate_board_token('UMJAHK23');
  assert v_new <> v_old and not exists (select 1 from get_public_board(v_old)), 'old board link stops working';

  select * into r from create_chama_v3('NEWGRP23', '{"name": "New", "members": [], "auditLog": []}', '90000000-0000-0000-0000-000000000009', null, 'Chair A');
  assert r.ok and r.rev = 1 and not r.replay, 'create protected group';
  select * into r from create_chama_v3('NEWGRP23', '{"name": "New", "members": [], "auditLog": []}', '90000000-0000-0000-0000-000000000009');
  assert r.ok and r.replay, 'create replay';
  assert (select count(*) from my_chamas()) = 2, 'my groups';
end $$;
reset role;
select pg_temp.login('', '');
set role anon;
select pg_temp.expect_error($$select * from get_public_board('UMJAHK23')$$, 'invalid board link');
select pg_temp.expect_error($$select * from create_chama_v3('ANONGRP2', '{}', gen_random_uuid())$$, 'permission denied%');
reset role;
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000003', 'grace@example.com');
set role authenticated;
select pg_temp.expect_error($$select rotate_board_token('UMJAHK23')$$, '%only the chair or treasurer%');
do $$ declare r record; begin
  select * into r from create_chama_v3('NEWGRP23', '{"name": "Mine now"}', gen_random_uuid());
  assert not r.ok, 'cannot take over an existing code';
end $$;
reset role;

-- 10. M-Pesa results: written only by the service role, read by members.
select pg_temp.login('', '');
set role anon;
select pg_temp.expect_error($$select record_stk_request('ws_CO_1', 'mr1', 'UMJAHK23', '254712000003', 2000)$$, 'permission denied%');
select pg_temp.expect_error($$select record_stk_result('ws_CO_1', 0, 'ok', 'QH1', 2000)$$, 'permission denied%');
select pg_temp.expect_error($$select * from get_stk_status('UMJAHK23', 'ws_CO_1')$$, '%not a member%');
reset role;
set role service_role;
do $$ begin
  perform record_stk_request('ws_CO_1', 'mr1', 'UMJAHK23', '254712000003', 2000, 'aaaaaaaa-0000-0000-0000-000000000001');
  assert record_stk_result('ws_CO_1', 0, 'The service request is processed successfully.', 'qh12 abc!', 2000), 'first result';
  assert not record_stk_result('ws_CO_1', 1032, 'Cancelled', null, null), 'later results ignored';
end $$;
reset role;
select pg_temp.login('aaaaaaaa-0000-0000-0000-000000000001', 'chair@example.com');
set role authenticated;
do $$ declare r record; begin
  select * into r from get_stk_status('UMJAHK23', 'ws_CO_1');
  assert r.status = 'success' and r.mpesa_receipt = 'QH12ABC' and r.member_ref = 'm3' and r.amount = 2000, 'status';
end $$;
reset role;

-- 11. History is append-only even for the table owner; purge needs an explicit switch.
select pg_temp.expect_error($$update chama_audit set summary = 'x'$$, '%append-only%');
select pg_temp.expect_error($$delete from chama_audit$$, '%append-only%');
select pg_temp.expect_error($$truncate chama_audit$$, '%append-only%');
begin;
set local chamaflow.allow_purge = 'on';
delete from cloud_chamas where share_code = 'NEWGRP23';
rollback;

select 'roles_audit: all assertions passed' as result;
