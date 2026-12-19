/**
 * Integration: the app's real ledger operations, pushed through the real SQL
 * rules (PostgREST + Postgres in throwaway containers, see
 * scripts/test-integration.sh). Checks that everything the client produces is
 * accepted, and that tampering and role abuse are refused by the database.
 * Never touches a real Supabase project.
 */
import { describe, expect, it } from 'vitest';
import type { Chama } from '../types';
import { pushChama, type RpcResult, type PushResult } from '../syncOutbox';
import {
  addMember, confirmClaim, issueLoan, memberLeaves, recordContribution, recordPayout, repayLoan,
  reverseContribution, reverseRepayment, updateSettings, recordFine, reverseLoan, type LedgerResult,
} from '../ledger';
import { appendAudit } from '../audit';
import { buildPublicBoard, ensureAuditGenesis } from '../lib';
import { makeChama } from '../__tests__/fixtures';

const BASE = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.POSTGREST_URL || 'http://localhost:3999';
const SECRET = 'integration-test-secret-at-least-32-chars';
const b64url = (b: ArrayBuffer | string) =>
  btoa(typeof b === 'string' ? b : String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function jwt(sub: string, email: string, role = 'authenticated') {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ sub, email, role, exp: Math.floor(Date.now() / 1000) + 3600 }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

function rpcAs(token: string | null) {
  return async (fn: string, args: Record<string, unknown>): Promise<RpcResult> => {
    const res = await fetch(`${BASE}/rpc/${fn}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) return { data: null, error: { message: data?.message || String(res.status), code: data?.code } };
    return { data, error: null };
  };
}

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
let n = 0;
const pid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;

const ok = (r: LedgerResult) => {
  expect(r.error).toBeUndefined();
  return r.chama;
};
const ack = (c: Chama, r: PushResult): Chama => {
  expect(r).toMatchObject({ ok: true });
  if (!r.ok) throw new Error(r.error);
  return { ...c, cloudShareCode: r.shareCode, cloudRev: r.rev, cloudSyncedFingerprint: r.syncedFingerprint };
};

describe('client <-> database integration (local PostgREST)', () => {
  it('real client ledgers pass the database rules; tampering and role abuse are refused', async () => {
    const chairT = await jwt('aaaaaaaa-0000-0000-0000-00000000000a', 'chair@example.com');
    const secT = await jwt('aaaaaaaa-0000-0000-0000-00000000000b', 'sec@example.com');
    const chairRpc = rpcAs(chairT);
    const deps = (rpc: ReturnType<typeof rpcAs>, c: Chama) => ({
      rpc, store: store(), newPushId: pid, newShareCode: () => 'QWERTYZ2', mode: 'v3' as const, board: buildPublicBoard(c), displayName: 'Chair',
    });

    // 1. Build a real ledger with the app's own operations, create as protected group.
    let c = ensureAuditGenesis(makeChama({ members: [], payoutOrder: [] }));
    for (const name of ['Amina', 'James', 'Grace']) c = ok(addMember(c, { name, phone: `07120000${name.length}${name.charCodeAt(0) % 10}` }, 'Chair'));
    const [a, b, g] = c.members.map((m) => m.id);
    c = ok(recordContribution(c, { memberId: a!, amount: 2000, status: 'confirmed', mpesaCode: 'QA1' }, 'Chair'));
    c = ok(recordContribution(c, { memberId: b!, amount: 2000, status: 'claimed' }, 'Chair'));
    c = ok(recordContribution(c, { memberId: g!, amount: 1500.5, status: 'confirmed' }, 'Chair'));
    c = ack(c, await pushChama(c, deps(chairRpc, c)));
    expect(c.cloudRev).toBe(1);

    // 2. Every kind of change, pushed one batch at a time.
    const steps: ((x: Chama) => LedgerResult)[] = [
      (x) => confirmClaim(x, x.contributions.find((k) => k.status === 'claimed')!.id, 'QB2', 'Chair'),
      (x) => recordPayout(x, { memberId: a!, amount: 1000 }, 'Chair'),
      (x) => reverseContribution(x, x.contributions.find((k) => k.mpesaCode === 'QA1')!.id, 'wrong member', 'Chair'),
      (x) => recordFine(x, { memberId: b!, amount: 100, reason: 'Late' }, 'Chair'),
      (x) => issueLoan(x, { memberId: g!, principal: 1000, interestRate: 10, dueDate: '2027-01-31' }, 'Chair'),
      (x) => repayLoan(x, { loanId: x.loans[0]!.id, amount: 500, mpesaCode: 'RP1' }, 'Chair'),
      (x) => reverseRepayment(x, x.loanRepayments[0]!.id, 'code did not exist', 'Chair'),
      (x) => reverseLoan(x, x.loans[0]!.id, 'meeting cancelled', 'Chair'),
      (x) => memberLeaves(x, b!, 'moved', 'Chair'),
      (x) => updateSettings(x, { contributionAmount: 2500, mpesaTill: '123456' }, 'Chair'),
    ];
    for (const step of steps) {
      c = ok(step(c));
      c = ack(c, await pushChama(c, deps(chairRpc, c)));
    }
    expect(c.cloudRev).toBe(11);

    // Server history == local history.
    const log = await chairRpc('chama_audit_log', { p_code: 'QWERTYZ2', p_limit: 500 });
    const rows = log.data as { seq: number; entry_hash: string; actor_label: string }[];
    expect(rows).toHaveLength(c.auditLog.length);
    expect(rows.map((r) => r.entry_hash).reverse()).toEqual(c.auditLog.map((e) => e.hash));
    expect(rows[0]!.actor_label).toBe('Chair (chair@example.com)');

    // Public board works and carries no share code.
    const meta = (await chairRpc('get_chama_v3', { p_code: 'QWERTYZ2' })).data as { board_token: string }[];
    const board = (await rpcAs(null)('get_public_board', { p_token: meta[0]!.board_token })).data as { board: Record<string, unknown> }[];
    expect(board[0]!.board.name).toBe('Test Chama');
    expect(JSON.stringify(board[0]!.board)).not.toContain('QWERTYZ2');

    // 3. Tampering: edit an old amount (with a history entry) -> refused, nothing written.
    const tampered = appendAudit(
      { ...c, contributions: c.contributions.map((k) => (k.mpesaCode === 'QB2' ? { ...k, amount: 20 } : k)) },
      { actor: 'Chair', action: 'settings.update', summary: 'nothing to see' },
    );
    const refused = await pushChama(tampered, deps(chairRpc, tampered));
    expect(refused).toMatchObject({ ok: false, retryable: false, error: expect.stringMatching(/reversing entries/) });

    // 4. Secretary via invite: may log a claim, may not confirm it.
    const token = (await chairRpc('create_chama_invite', { p_code: 'QWERTYZ2', p_role: 'secretary' })).data as string;
    const secRpc = rpcAs(secT);
    expect((await secRpc('accept_chama_invite', { p_token: token })).error).toBeNull();
    let s: Chama = { ...(((await secRpc('get_chama_v3', { p_code: 'QWERTYZ2' })).data as { payload: Chama }[])[0]!.payload), cloudRev: 11, cloudShareCode: 'QWERTYZ2' };
    s = ok(recordContribution(s, { memberId: g!, amount: 2500, status: 'claimed' }, 'Sec'));
    s = ack(s, await pushChama(s, deps(secRpc, s)));
    const conf = ok(confirmClaim(s, s.contributions[0]!.id, 'QG3', 'Sec'));
    expect(await pushChama(conf, deps(secRpc, conf))).toMatchObject({ ok: false, error: expect.stringMatching(/only a treasurer or chair|cannot record/) });

    // 5. STK: who may prompt which phone; the callback result reaches the treasurer only via the service role.
    const grace = s.members.find((m) => m.id === g)!;
    expect((await chairRpc('stk_authorize', { p_code: 'QWERTYZ2', p_msisdn: grace.phone })).data).toBe('ok');
    expect((await rpcAs(null)('stk_authorize', { p_code: 'QWERTYZ2', p_msisdn: grace.phone })).data).not.toBe('ok');
    const service = rpcAs(await jwt('00000000-0000-0000-0000-000000000000', '', 'service_role'));
    const reqRow = { p_checkout_request_id: 'ws_CO_it1', p_merchant_request_id: 'mr', p_code: 'QWERTYZ2', p_msisdn: '254712000001', p_amount: 2500, p_requested_by: null };
    expect((await chairRpc('record_stk_request', reqRow)).error).not.toBeNull(); // users cannot plant requests
    expect((await service('record_stk_request', reqRow)).error).toBeNull();
    const result = { p_checkout_request_id: 'ws_CO_it1', p_result_code: 0, p_result_desc: 'ok', p_receipt: 'QIT123', p_paid_amount: 2500 };
    expect((await rpcAs(null)('record_stk_result', result)).error).not.toBeNull();
    expect((await service('record_stk_result', result)).error).toBeNull();
    expect((await service('record_stk_result', { ...result, p_receipt: 'FORGED' })).error).toBeNull(); // first result wins
    const st = (await chairRpc('get_stk_status', { p_code: 'QWERTYZ2', p_checkout_request_id: 'ws_CO_it1' })).data as Record<string, unknown>[];
    expect(st[0]).toMatchObject({ status: 'success', mpesa_receipt: 'QIT123', paid_amount: 2500 });
    expect((await rpcAs(null)('get_stk_status', { p_code: 'QWERTYZ2', p_checkout_request_id: 'ws_CO_it1' })).error).not.toBeNull();

    // 6. Legacy share-code access to the protected group is refused.
    const anonPut = await rpcAs(null)('put_chama_v2', { p_code: 'QWERTYZ2', p_expected_rev: 12, p_payload: {}, p_push_id: pid() });
    expect(anonPut.error?.message).toMatch(/protected/);
  });
});
