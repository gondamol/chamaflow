/**
 * Daraja STK callback sink. Never changes the ledger: the treasurer still confirms.
 *
 * Daraja does not sign callbacks, so anyone can POST here. This handler:
 *  - if MPESA_CALLBACK_TOKEN is set, requires ?token=<same value>
 *    (stk-push.js appends it to CallBackURL), else 403;
 *  - records the result (status, receipt, amount) with record_stk_result ONLY when
 *    both SUPABASE_SERVICE_ROLE_KEY and MPESA_CALLBACK_TOKEN are set, so an
 *    unauthenticated POST can never plant a receipt. Only prompts that stk-push
 *    recorded can be updated, and only once (first result wins);
 *  - logs only non-PII fields; ignores oversized bodies.
 * The treasurer sees the receipt and confirms the contribution. If this ever credits
 * contributions automatically, verify with Daraja's STK query API first.
 */

const MAX_BODY = 16 * 1024;

function ack(status = 200) {
  return new Response(JSON.stringify({ ResultCode: 0, ResultDesc: 'Accepted' }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export async function POST(request) {
  const expected = process.env.MPESA_CALLBACK_TOKEN;
  if (expected) {
    const got = new URL(request.url).searchParams.get('token') || '';
    if (got !== expected) {
      return new Response(JSON.stringify({ ResultCode: 1, ResultDesc: 'Rejected' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return ack();
    const cb = JSON.parse(text)?.Body?.stkCallback;
    if (cb && typeof cb === 'object') {
      const checkoutRequestId = String(cb.CheckoutRequestID || '').slice(0, 64);
      console.log(
        '[mpesa callback]',
        JSON.stringify({
          merchantRequestId: String(cb.MerchantRequestID || '').slice(0, 64),
          checkoutRequestId,
          resultCode: cb.ResultCode,
          resultDesc: String(cb.ResultDesc || '').slice(0, 200),
        }),
      );
      if (expected && checkoutRequestId) await recordResult(checkoutRequestId, cb);
    }
  } catch {
    /* ignore malformed */
  }
  return ack();
}

function metaItem(cb, name) {
  const items = cb?.CallbackMetadata?.Item;
  if (!Array.isArray(items)) return null;
  const it = items.find((i) => i && i.Name === name);
  return it && it.Value !== undefined ? it.Value : null;
}

async function recordResult(checkoutRequestId, cb) {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const service = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !service) return;
  const code = Number(cb.ResultCode);
  const amount = Number(metaItem(cb, 'Amount'));
  try {
    const res = await fetch(`${url}/rest/v1/rpc/record_stk_result`, {
      method: 'POST',
      headers: { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_checkout_request_id: checkoutRequestId,
        p_result_code: Number.isInteger(code) ? code : -1,
        p_result_desc: String(cb.ResultDesc || '').slice(0, 200),
        p_receipt: code === 0 ? String(metaItem(cb, 'MpesaReceiptNumber') || '').slice(0, 20) : null,
        p_paid_amount: code === 0 && Number.isFinite(amount) ? amount : null,
      }),
    });
    if (!res.ok) console.error('[mpesa callback] record_stk_result failed:', res.status);
  } catch (e) {
    console.error('[mpesa callback] record_stk_result error:', e instanceof Error ? e.message : e);
  }
}
