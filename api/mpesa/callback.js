/**
 * Daraja STK callback sink — log only (soft ledger still treasurer-confirmed).
 *
 * Daraja does not sign callbacks, so anyone can POST here. This handler has no side
 * effects (it never updates the ledger), and:
 *  - if MPESA_CALLBACK_TOKEN is set, requests must carry ?token=<same value>
 *    (stk-push.js appends it to CallBackURL) or are rejected with 403;
 *  - only non-PII fields are logged (no phone numbers / raw body);
 *  - oversized bodies are ignored.
 * If this ever starts crediting contributions, it must instead confirm the payment via
 * Daraja's STK query API (or C2B validation) rather than trust this body.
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
      console.log(
        '[mpesa callback]',
        JSON.stringify({
          merchantRequestId: String(cb.MerchantRequestID || '').slice(0, 64),
          checkoutRequestId: String(cb.CheckoutRequestID || '').slice(0, 64),
          resultCode: cb.ResultCode,
          resultDesc: String(cb.ResultDesc || '').slice(0, 200),
        }),
      );
    }
  } catch {
    /* ignore malformed */
  }
  return ack();
}
