/**
 * Vercel serverless: Safaricom Daraja STK Push.
 * Secrets via env only (never VITE_*).
 * Without Daraja credentials → demo mode JSON (no real prompt is sent).
 *
 * Abuse controls:
 *  - Live STK requires a valid cloud share code. The database decides via the
 *    stk_authorize RPC, called with the caller's own Supabase session token when sent:
 *      protected groups:   signed-in officers may prompt any active member's phone,
 *                          signed-in members only their own phone;
 *      unprotected groups: the share code plus a member's phone (previous behaviour).
 *    If the accounts migration is not applied yet, falls back to the get_chama lookup.
 *  - When SUPABASE_SERVICE_ROLE_KEY is set, accepted prompts are recorded
 *    (record_stk_request) so the callback result can be matched and shown to the treasurer.
 *  - Phone must be a Kenyan mobile MSISDN (2547XXXXXXXX / 2541XXXXXXXX).
 *  - Amount must be an integer in [1, MPESA_MAX_AMOUNT] (default 100000 KES).
 *  - PartyB / BusinessShortCode always come from env, never from the request body.
 *  - Browser CORS restricted to same origin + ALLOWED_ORIGINS.
 *  - Best-effort in-memory rate limits per IP, per phone and per share code.
 *    NOTE: memory is per function instance; limits reset on cold start and are not
 *    shared across concurrent instances/regions. Use Vercel WAF rate limiting or a
 *    shared store (e.g. Upstash/KV) for hard guarantees.
 *  - Live mode fails closed (503) if Supabase env needed for verification is missing.
 */

const PHONE_RE = /^254(7|1)\d{8}$/;
const SHARE_CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;
const DEFAULT_MAX_AMOUNT = 100000;
const HARD_MAX_AMOUNT = 250000; // M-Pesa per-transaction ceiling

const WINDOW_MS = 10 * 60 * 1000;
const LIMITS = { ip: 10, phone: 3, code: 20 };
const buckets = new Map(); // key -> number[] (timestamps)

function rateLimited(key, limit) {
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= limit) {
    buckets.set(key, hits);
    return true;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 5000) {
    // crude memory bound: drop expired keys
    for (const [k, v] of buckets) {
      if (!v.some((t) => now - t < WINDOW_MS)) buckets.delete(k);
    }
  }
  return false;
}

function allowedOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return { ok: true, origin: null }; // non-browser / same-origin navigation
  const self = new URL(request.url).origin;
  const extra = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return { ok: origin === self || extra.includes(origin), origin };
}

function json(status, data, origin) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(JSON.stringify(data), { status, headers });
}

function clientIp(request) {
  const xff = request.headers.get('x-forwarded-for') || '';
  return xff.split(',')[0].trim() || request.headers.get('x-real-ip') || 'unknown';
}

function configured() {
  return Boolean(
    process.env.MPESA_CONSUMER_KEY &&
      process.env.MPESA_CONSUMER_SECRET &&
      process.env.MPESA_SHORTCODE &&
      process.env.MPESA_PASSKEY,
  );
}

function maxAmount() {
  const n = Number(process.env.MPESA_MAX_AMOUNT);
  if (Number.isInteger(n) && n >= 1) return Math.min(n, HARD_MAX_AMOUNT);
  return DEFAULT_MAX_AMOUNT;
}

function toMsisdn(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0') && d.length === 10) d = `254${d.slice(1)}`;
  else if (d.length === 9 && (d.startsWith('7') || d.startsWith('1'))) d = `254${d}`;
  return PHONE_RE.test(d) ? d : null;
}

function clean(s, max) {
  return String(s || '')
    .replace(/[^A-Za-z0-9 -]/g, '')
    .trim()
    .slice(0, max);
}

function supabaseEnv() {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const key = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  return { url, key };
}

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/** The caller's Supabase access token (JWT) if they sent one. Verified by Supabase, not here. */
function userToken(request) {
  const m = BEARER_RE.exec(request.headers.get('authorization') || '');
  return m ? m[1] : null;
}

/** `sub` of an access token that Supabase has already accepted (no signature check here). */
function tokenSubject(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.sub === 'string' && /^[0-9a-f-]{36}$/i.test(payload.sub) ? payload.sub : null;
  } catch {
    return null;
  }
}

/**
 * 'ok' or a refusal reason from the database. Throws on infra errors.
 * Returns null if stk_authorize does not exist yet (accounts migration not applied).
 */
async function authorize(code, phone, token) {
  const { url, key } = supabaseEnv();
  if (!url || !key) throw new Error('verification-not-configured');
  const res = await fetch(`${url}/rest/v1/rpc/stk_authorize`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${token || key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_code: code, p_msisdn: phone }),
  });
  if (res.status === 404) return null;
  if (res.status === 401) return 'sign in again';
  if (!res.ok) throw new Error(`verification-failed-${res.status}`);
  const out = await res.json();
  return typeof out === 'string' ? out : 'refused';
}

/** Best-effort: remember an accepted prompt so the callback result can be shown. */
async function recordRequest(row) {
  const { url } = supabaseEnv();
  const service = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !service) return;
  try {
    const res = await fetch(`${url}/rest/v1/rpc/record_stk_request`, {
      method: 'POST',
      headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(row),
    });
    if (!res.ok) console.error('[stk-push] record_stk_request failed:', res.status);
  } catch (e) {
    console.error('[stk-push] record_stk_request error:', e instanceof Error ? e.message : e);
  }
}

/** Legacy check (accounts migration not applied): phone must be in the group's members. */
async function lookupChama(code) {
  const { url, key } = supabaseEnv();
  if (!url || !key) throw new Error('verification-not-configured');
  const res = await fetch(`${url}/rest/v1/rpc/get_chama`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_code: code }),
  });
  if (!res.ok) throw new Error(`verification-failed-${res.status}`);
  const rows = await res.json();
  const row = Array.isArray(rows) ? rows[0] : rows;
  return row && row.payload ? row.payload : null;
}

async function getToken(base, key, secret) {
  const auth = Buffer.from(`${key}:${secret}`).toString('base64');
  const res = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`Token failed: ${res.status}`);
  const data = await res.json();
  if (!data.access_token) throw new Error('No access_token');
  return data.access_token;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

export async function OPTIONS(request) {
  const { ok, origin } = allowedOrigin(request);
  if (!ok) return new Response(null, { status: 403 });
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(null, { status: 204, headers });
}

export async function POST(request) {
  const { ok: originOk, origin } = allowedOrigin(request);
  if (!originOk) return json(403, { ok: false, error: 'Origin not allowed', mode: 'unavailable' });

  if (rateLimited(`ip:${clientIp(request)}`, LIMITS.ip)) {
    return json(429, { ok: false, error: 'Too many requests, try again later', mode: 'unavailable' }, origin);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { ok: false, error: 'Invalid JSON', mode: 'unavailable' }, origin);
  }
  if (!body || typeof body !== 'object') {
    return json(400, { ok: false, error: 'Invalid JSON', mode: 'unavailable' }, origin);
  }

  const phone = toMsisdn(body.phone);
  if (!phone) {
    return json(400, { ok: false, error: 'Enter a valid Kenya mobile (2547… or 2541…)', mode: 'unavailable' }, origin);
  }
  const amount = Number(body.amount);
  const max = maxAmount();
  if (!Number.isInteger(amount) || amount < 1 || amount > max) {
    return json(400, { ok: false, error: `Amount must be a whole number from 1 to ${max}`, mode: 'unavailable' }, origin);
  }

  const phoneLimited = () =>
    rateLimited(`phone:${phone}`, LIMITS.phone)
      ? json(429, { ok: false, error: 'Too many prompts to this phone, try again later', mode: 'unavailable' }, origin)
      : null;

  if (!configured()) {
    const limited = phoneLimited();
    if (limited) return limited;
    return json(
      200,
      {
        ok: true,
        mode: 'demo',
        demo: true,
        checkoutRequestId: `DEMO${Date.now()}`,
        merchantRequestId: `DEMO${Date.now()}`,
        customerMessage:
          'Demo STK (Daraja not configured). Set MPESA_* env on Vercel for live prompts.',
      },
      origin,
    );
  }

  // ── Live mode: require a real chama and a member phone ──
  const shareCode = String(body.shareCode || '').trim().toUpperCase();
  if (!SHARE_CODE_RE.test(shareCode)) {
    return json(403, { ok: false, error: 'Enable cloud sync for this group before sending live STK', mode: 'live' }, origin);
  }
  if (rateLimited(`code:${shareCode}`, LIMITS.code)) {
    return json(429, { ok: false, error: 'Too many requests for this group, try again later', mode: 'live' }, origin);
  }

  const userJwt = userToken(request);
  try {
    const verdict = await authorize(shareCode, phone, userJwt);
    if (verdict === null) {
      // Accounts migration not applied yet: previous member-phone check.
      const chama = await lookupChama(shareCode);
      if (!chama) {
        return json(403, { ok: false, error: 'Unknown group share code', mode: 'live' }, origin);
      }
      const memberPhones = new Set(
        (Array.isArray(chama.members) ? chama.members : []).map((m) => toMsisdn(m && m.phone)).filter(Boolean),
      );
      if (!memberPhones.has(phone)) {
        return json(
          403,
          { ok: false, error: 'Phone is not a member of this group (push latest members to cloud first)', mode: 'live' },
          origin,
        );
      }
    } else if (verdict !== 'ok') {
      return json(403, { ok: false, error: `Not allowed: ${verdict}`, mode: 'live' }, origin);
    }
  } catch (e) {
    console.error('[stk-push] share code verification unavailable:', e instanceof Error ? e.message : e);
    return json(503, { ok: false, error: 'STK temporarily unavailable', mode: 'live' }, origin);
  }
  // Counted only after the code/member checks so strangers cannot burn a member's quota.
  const limited = phoneLimited();
  if (limited) return limited;

  const env = process.env.MPESA_ENV === 'production' ? 'production' : 'sandbox';
  const base =
    env === 'production'
      ? 'https://api.safaricom.co.ke'
      : 'https://sandbox.safaricom.co.ke';

  try {
    const token = await getToken(
      base,
      process.env.MPESA_CONSUMER_KEY,
      process.env.MPESA_CONSUMER_SECRET,
    );
    const shortcode = process.env.MPESA_SHORTCODE;
    const passkey = process.env.MPESA_PASSKEY;
    const ts = timestamp();
    const password = Buffer.from(`${shortcode}${passkey}${ts}`).toString('base64');
    const callback = new URL(
      process.env.MPESA_CALLBACK_URL || `${new URL(request.url).origin}/api/mpesa/callback`,
    );
    if (process.env.MPESA_CALLBACK_TOKEN) {
      callback.searchParams.set('token', process.env.MPESA_CALLBACK_TOKEN);
    }

    const res = await fetch(`${base}/mpesa/stkpush/v1/processrequest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: ts,
        // Till (Buy Goods) numbers need CustomerBuyGoodsOnline with PartyB = till number.
        TransactionType:
          process.env.MPESA_TRANSACTION_TYPE === 'CustomerBuyGoodsOnline' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
        Amount: amount,
        PartyA: phone,
        // Never take the receiving shortcode from the client.
        PartyB: process.env.MPESA_PARTY_B || shortcode,
        PhoneNumber: phone,
        CallBackURL: callback.toString(),
        AccountReference: clean(body.accountRef, 12) || 'ChamaFlow',
        TransactionDesc: clean(body.description, 13) || 'Contribution',
      }),
    });

    const data = await res.json();
    if (!res.ok || data.ResponseCode !== '0') {
      return json(
        502,
        {
          ok: false,
          mode: 'live',
          error: data.errorMessage || data.ResponseDescription || 'STK rejected',
        },
        origin,
      );
    }

    await recordRequest({
      p_checkout_request_id: String(data.CheckoutRequestID || ''),
      p_merchant_request_id: String(data.MerchantRequestID || ''),
      p_code: shareCode,
      p_msisdn: phone,
      p_amount: amount,
      p_requested_by: userJwt ? tokenSubject(userJwt) : null,
    });

    return json(
      200,
      {
        ok: true,
        mode: 'live',
        checkoutRequestId: data.CheckoutRequestID,
        merchantRequestId: data.MerchantRequestID,
        customerMessage: data.CustomerMessage || 'Check your phone for M-Pesa PIN prompt.',
      },
      origin,
    );
  } catch (e) {
    console.error('[stk-push] live STK error:', e instanceof Error ? e.message : e);
    return json(500, { ok: false, mode: 'live', error: 'STK error' }, origin);
  }
}
