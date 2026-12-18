/**
 * Vercel serverless: Safaricom Daraja STK Push.
 * Secrets via env only (never VITE_*).
 * Without Daraja credentials → demo mode JSON (no real prompt is sent).
 *
 * Abuse controls (the app has no user accounts):
 *  - Live STK requires a valid cloud share code. The server looks the chama up via the
 *    get_chama RPC (anon key, same access the app already has) and only allows phones
 *    that belong to a member of that chama. Unknown code/phone → 403.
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

/** Returns the chama payload for a share code, null if not found. Throws on infra error. */
async function lookupChama(code) {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (!url || !key) throw new Error('verification-not-configured');
  const res = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/get_chama`, {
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
    'Access-Control-Allow-Headers': 'Content-Type',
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

  let chama;
  try {
    chama = await lookupChama(shareCode);
  } catch (e) {
    console.error('[stk-push] share code verification unavailable:', e instanceof Error ? e.message : e);
    return json(503, { ok: false, error: 'STK temporarily unavailable', mode: 'live' }, origin);
  }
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
        TransactionType: 'CustomerPayBillOnline',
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
