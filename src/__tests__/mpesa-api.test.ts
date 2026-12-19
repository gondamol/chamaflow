/**
 * Vercel M-Pesa handlers with fetch mocked (Node, not the Vercel runtime).
 * Daraja and Supabase are never contacted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain JS serverless handler
import * as stk from '../../api/mpesa/stk-push.js';
// @ts-expect-error plain JS serverless handler
import * as callback from '../../api/mpesa/callback.js';

type Call = { url: string; body: unknown; auth: string | null };
// Node globals without @types/node in the app tsconfig.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const ENV = {
  MPESA_CONSUMER_KEY: 'ck',
  MPESA_CONSUMER_SECRET: 'cs',
  MPESA_SHORTCODE: '174379',
  MPESA_PASSKEY: 'pk',
  SUPABASE_URL: 'https://db.example.test',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  MPESA_CALLBACK_TOKEN: 'cb-secret',
};

let calls: Call[];
let authorizeReply: { status: number; body: unknown };

function mockFetch() {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/rpc/stk_authorize')) return json(authorizeReply.status, authorizeReply.body);
    if (url.endsWith('/rpc/get_chama')) return json(200, [{ payload: { members: [{ phone: '0712000001' }] } }]);
    if (url.endsWith('/rpc/record_stk_request') || url.endsWith('/rpc/record_stk_result')) return json(200, null);
    if (url.includes('/oauth/v1/generate')) return json(200, { access_token: 'daraja-token' });
    if (url.includes('/stkpush/v1/processrequest')) {
      return json(200, { ResponseCode: '0', CheckoutRequestID: 'ws_CO_1', MerchantRequestID: 'mr_1', CustomerMessage: 'ok' });
    }
    return json(404, {});
  });
}

const JWT = `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ sub: 'aaaaaaaa-0000-0000-0000-000000000001' }))}.sig`;

function stkRequest(body: Record<string, unknown>, token?: string) {
  return new Request('https://app.example.test/api/mpesa/stk-push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 250)}` },
    body: JSON.stringify(body),
  });
}

let ipPhone = 100;
const phone = () => `07120${String(ipPhone++).padStart(5, '0')}`;

beforeEach(() => {
  calls = [];
  authorizeReply = { status: 200, body: 'ok' };
  Object.assign(env, ENV);
  vi.stubGlobal('fetch', mockFetch());
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(ENV)) delete env[k];
});

describe('stk-push', () => {
  it('asks the database with the caller token, sends the prompt, records it with the service key', async () => {
    const res = await stk.POST(stkRequest({ phone: phone(), amount: 2000, shareCode: 'ABCDEFGH' }, JWT));
    expect(res.status).toBe(200);
    const auth = calls.find((c) => c.url.endsWith('/rpc/stk_authorize'))!;
    expect(auth.auth).toBe(`Bearer ${JWT}`);
    const rec = calls.find((c) => c.url.endsWith('/rpc/record_stk_request'))!;
    expect(rec.auth).toBe('Bearer service-key');
    expect(rec.body).toMatchObject({ p_checkout_request_id: 'ws_CO_1', p_code: 'ABCDEFGH', p_amount: 2000, p_requested_by: 'aaaaaaaa-0000-0000-0000-000000000001' });
    const daraja = calls.find((c) => c.url.includes('processrequest'))!.body as Record<string, unknown>;
    expect(daraja.PartyB).toBe('174379');
    expect(daraja.TransactionType).toBe('CustomerPayBillOnline');
    expect(String(daraja.CallBackURL)).toContain('token=cb-secret');
  });

  it('without a session token, uses the anon key (unprotected groups)', async () => {
    await stk.POST(stkRequest({ phone: phone(), amount: 10, shareCode: 'ABCDEFGH' }));
    expect(calls.find((c) => c.url.endsWith('/rpc/stk_authorize'))!.auth).toBe('Bearer anon-key');
  });

  it('refuses when the database says no, and never contacts Daraja', async () => {
    authorizeReply = { status: 200, body: 'members can only send a prompt to their own phone' };
    const res = await stk.POST(stkRequest({ phone: phone(), amount: 10, shareCode: 'ABCDEFGH' }, JWT));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/own phone/);
    expect(calls.some((c) => c.url.includes('safaricom'))).toBe(false);
  });

  it('falls back to the member-phone lookup when the accounts migration is not applied', async () => {
    authorizeReply = { status: 404, body: {} };
    const member = await stk.POST(stkRequest({ phone: '0712000001', amount: 10, shareCode: 'ABCDEFGH' }));
    expect(member.status).toBe(200);
    const stranger = await stk.POST(stkRequest({ phone: phone(), amount: 10, shareCode: 'ABCDEFGH' }));
    expect(stranger.status).toBe(403);
  });

  it('treats a rejected session as needing sign-in, and infra errors as 503', async () => {
    authorizeReply = { status: 401, body: {} };
    expect((await stk.POST(stkRequest({ phone: phone(), amount: 10, shareCode: 'ABCDEFGH' }, JWT))).status).toBe(403);
    authorizeReply = { status: 500, body: {} };
    expect((await stk.POST(stkRequest({ phone: phone(), amount: 10, shareCode: 'ABCDEFGH' }))).status).toBe(503);
  });
});

function cbRequest(token: string | null, body: unknown) {
  const url = `https://app.example.test/api/mpesa/callback${token ? `?token=${token}` : ''}`;
  return new Request(url, { method: 'POST', body: JSON.stringify(body) });
}

const SUCCESS = {
  Body: {
    stkCallback: {
      MerchantRequestID: 'mr_1',
      CheckoutRequestID: 'ws_CO_1',
      ResultCode: 0,
      ResultDesc: 'The service request is processed successfully.',
      CallbackMetadata: {
        Item: [
          { Name: 'Amount', Value: 2000 },
          { Name: 'MpesaReceiptNumber', Value: 'QH12ABC' },
          { Name: 'PhoneNumber', Value: 254712000001 },
        ],
      },
    },
  },
};

describe('callback', () => {
  it('records the result with the service key when the token matches', async () => {
    const res = await callback.POST(cbRequest('cb-secret', SUCCESS));
    expect(res.status).toBe(200);
    const rec = calls.find((c) => c.url.endsWith('/rpc/record_stk_result'))!;
    expect(rec.auth).toBe('Bearer service-key');
    expect(rec.body).toEqual({
      p_checkout_request_id: 'ws_CO_1',
      p_result_code: 0,
      p_result_desc: 'The service request is processed successfully.',
      p_receipt: 'QH12ABC',
      p_paid_amount: 2000,
    });
  });

  it('rejects a wrong token and records nothing', async () => {
    expect((await callback.POST(cbRequest('nope', SUCCESS))).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('never records without a callback token configured (unsigned callbacks could plant receipts)', async () => {
    delete env.MPESA_CALLBACK_TOKEN;
    expect((await callback.POST(cbRequest(null, SUCCESS))).status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  it('records a failure without receipt or amount', async () => {
    const failed = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_2', ResultCode: 1032, ResultDesc: 'Request cancelled by user' } } };
    await callback.POST(cbRequest('cb-secret', failed));
    expect(calls[0]!.body).toMatchObject({ p_result_code: 1032, p_receipt: null, p_paid_amount: null });
  });
});
