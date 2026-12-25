import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function safeHexEqual(expected, received) {
  if (typeof received !== 'string' || !/^[0-9a-f]+$/i.test(received)) return false;
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(received.toLowerCase(), 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

const hmacHex = (secret, message) => createHmac('sha256', secret).update(message).digest('hex');

// Razorpay Checkout (orders): HMAC_SHA256(order_id + "|" + razorpay_payment_id, key_secret). The order id must be
// the one the server created, never the one echoed by the browser.
export function verifyRazorpayPaymentSignature({ orderId, paymentId, signature, keySecret }) {
  if (!orderId || !paymentId || !keySecret) return false;
  return safeHexEqual(hmacHex(keySecret, `${orderId}|${paymentId}`), signature);
}

// Razorpay Checkout (subscriptions): HMAC_SHA256(razorpay_payment_id + "|" + subscription_id, key_secret).
export function verifyRazorpaySubscriptionSignature({ subscriptionId, paymentId, signature, keySecret }) {
  if (!subscriptionId || !paymentId || !keySecret) return false;
  return safeHexEqual(hmacHex(keySecret, `${paymentId}|${subscriptionId}`), signature);
}

// Razorpay webhooks: HMAC_SHA256 of the raw request body with the webhook secret, in X-Razorpay-Signature.
export function verifyRazorpayWebhook({ rawBody, signature, secret }) {
  if (!Buffer.isBuffer(rawBody) || !secret) return false;
  return safeHexEqual(hmacHex(secret, rawBody), signature);
}

// Stripe webhooks: Stripe-Signature "t=<unix>,v1=<hex>[,v1=...]"; the signed payload is "<t>.<raw body>".
// Only v1 entries count (v0 and debug entries are ignored) and the timestamp must be within the tolerance.
export function verifyStripeWebhook({ rawBody, header, secret, toleranceSeconds = 300, now = Date.now() }) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== 'string' || !secret || !(toleranceSeconds > 0)) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === 't') timestamp = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || !signatures.length) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  if (!signatures.some((signature) => safeHexEqual(expected, signature))) return false;
  return Math.abs(now / 1000 - Number(timestamp)) <= toleranceSeconds;
}

export function stripeSignatureHeader({ rawBody, secret, timestamp = Math.floor(Date.now() / 1000) }) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

export function razorpaySignature(secret, message) {
  return hmacHex(secret, message);
}

export function bodyDigest(rawBody) {
  return createHash('sha256').update(rawBody).digest('hex');
}
