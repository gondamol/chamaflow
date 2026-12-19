-- Assertions for 20261219000000_idempotent_chama_push.sql.
-- Run with scripts/test-db.sh (disposable Postgres container). Fails loudly.
set role anon;

do $$
declare r record;
begin
  select * into r from create_chama_v2('ABCDEFGH', '{"v":1}', '11111111-1111-1111-1111-111111111111');
  assert r.ok and r.rev = 1 and not r.replay, 'create';

  -- Lost ack: same push id retried -> replay, not a new group / not an error.
  select * into r from create_chama_v2('ABCDEFGH', '{"v":1}', '11111111-1111-1111-1111-111111111111');
  assert r.ok and r.rev = 1 and r.replay, 'create replay';

  -- A different device using the same code is refused.
  select * into r from create_chama_v2('ABCDEFGH', '{"v":9}', '22222222-2222-2222-2222-222222222222');
  assert not r.ok and r.rev = 1, 'create collision';

  select * into r from put_chama_v2('ABCDEFGH', 1, '{"v":2}', '33333333-3333-3333-3333-333333333333');
  assert r.ok and r.rev = 2 and not r.replay, 'put';

  -- Lost ack on put: retry is a replay, not a false conflict.
  select * into r from put_chama_v2('ABCDEFGH', 1, '{"v":2}', '33333333-3333-3333-3333-333333333333');
  assert r.ok and r.rev = 2 and r.replay, 'put replay';

  -- Stale writer with a new push id: conflict, current rev reported.
  select * into r from put_chama_v2('ABCDEFGH', 1, '{"v":7}', '44444444-4444-4444-4444-444444444444');
  assert not r.ok and r.rev = 2, 'stale put conflicts';

  -- Another write lands (legacy v1 client); our old push id must no longer replay.
  select * into r from put_chama('ABCDEFGH', 2, '{"v":3}');
  assert r.ok and r.rev = 3, 'v1 put';
  select * into r from put_chama_v2('ABCDEFGH', 1, '{"v":2}', '33333333-3333-3333-3333-333333333333');
  assert not r.ok and r.rev = 3 and not r.replay, 'no replay after a later write';

  select * into r from put_chama_v2('ZZZZZZZZ', 1, '{}', '55555555-5555-5555-5555-555555555555');
  assert not r.ok and r.rev is null, 'missing code';

  select * into r from get_chama('ABCDEFGH');
  assert r.payload = '{"v":3}'::jsonb and r.rev = 3, 'final state';
end
$$;

-- anon still has no direct table access.
do $$
begin
  perform 1 from public.cloud_chamas;
  raise exception 'anon could read cloud_chamas directly';
exception when insufficient_privilege then
  null;
end
$$;

reset role;
select 'idempotent_push: all assertions passed' as result;
