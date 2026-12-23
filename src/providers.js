// Outbound providers: Telnyx SMS (with demo simulator) and Web Push (VAPID, no payload)
import { b64url, b64urlEncodeStr, b64ToBytes } from './util.js';

// ---------- SMS ----------

export const smsLive = (env) => Boolean(env.TELNYX_API_KEY && env.TELNYX_FROM);

/**
 * Send one SMS. Returns { ok, id?, retry?, error? }
 *  ok=true            accepted by provider
 *  ok=false,retry=true temporary problem -> try again later
 *  ok=false,retry=false permanent problem -> mark failed
 */
export async function sendSms(env, to, text) {
  if (!smsLive(env)) return simulateSms(to);

  const body = { from: env.TELNYX_FROM, to, text };
  if (env.TELNYX_PROFILE_ID) body.messaging_profile_id = env.TELNYX_PROFILE_ID;
  if (env.PUBLIC_URL) {
    const key = env.WEBHOOK_SECRET ? `?key=${encodeURIComponent(env.WEBHOOK_SECRET)}` : '';
    body.webhook_url = `${env.PUBLIC_URL.replace(/\/$/, '')}/api/webhooks/telnyx${key}`;
  }

  let res;
  try {
    res = await fetch('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.TELNYX_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, retry: true, error: `network: ${e.message}` };
  }
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (res.ok && data?.data?.id) return { ok: true, id: data.data.id };

  const e = data?.errors?.[0];
  const error = e ? `${e.code || res.status}: ${e.title || ''} ${e.detail || ''}`.trim() : `HTTP ${res.status}`;
  const retry = res.status === 429 || res.status === 408 || res.status >= 500;
  return { ok: false, retry, error };
}

// Demo mode: no texts leave the system. Numbers ending in 0000 fail so you can see failure handling.
function simulateSms(to) {
  if (to.endsWith('0000')) return { ok: false, retry: false, error: 'simulated: number unreachable', simulated: true };
  return { ok: true, id: `sim-${crypto.randomUUID()}`, simulated: true };
}

// ---------- Web Push ----------

export const pushLive = (env) => Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK);

let cachedKey = null;
const jwtCache = new Map();

async function vapidHeader(env, endpoint) {
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  const hit = jwtCache.get(aud);
  if (hit && hit.exp - now > 600) return hit.header;

  if (!cachedKey) {
    cachedKey = await crypto.subtle.importKey('jwk', JSON.parse(env.VAPID_PRIVATE_JWK), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }
  const exp = now + 12 * 3600;
  const unsigned = `${b64urlEncodeStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64urlEncodeStr(
    JSON.stringify({ aud, exp, sub: env.VAPID_SUBJECT || 'mailto:office@example.com' })
  )}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, cachedKey, new TextEncoder().encode(unsigned));
  const header = `vapid t=${unsigned}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
  jwtCache.set(aud, { exp, header });
  return header;
}

/**
 * Send a payload-less push ("tickle"). The service worker then fetches the
 * resident's inbox from our API, so we never need payload encryption.
 * Returns { ok, gone?, retry?, error? }
 */
export async function sendPush(env, endpoint, urgent) {
  // Demo/test devices: accepted without any network call
  if (new URL(endpoint).hostname.endsWith('.demo.invalid')) return { ok: true };
  if (!pushLive(env)) return { ok: false, retry: false, error: 'push not configured (VAPID keys missing)' };
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: await vapidHeader(env, endpoint),
        ttl: urgent ? '86400' : '172800',
        urgency: urgent ? 'high' : 'normal',
        'content-length': '0',
      },
    });
  } catch (e) {
    return { ok: false, retry: true, error: `network: ${e.message}` };
  }
  if (res.status >= 200 && res.status < 300) return { ok: true };
  if (res.status === 404 || res.status === 410) return { ok: false, gone: true, retry: false, error: 'subscription expired' };
  const retry = res.status === 429 || res.status >= 500;
  let text = '';
  try { text = (await res.text()).slice(0, 200); } catch { /* ignore */ }
  return { ok: false, retry, error: `push HTTP ${res.status} ${text}`.trim() };
}

// ---------- Telnyx webhook signature (Ed25519) ----------

export async function verifyTelnyxSignature(env, request, rawBody) {
  if (!env.TELNYX_PUBLIC_KEY) return null; // not configured -> caller decides
  const sig = request.headers.get('telnyx-signature-ed25519');
  const ts = request.headers.get('telnyx-timestamp');
  if (!sig || !ts) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const data = new TextEncoder().encode(`${ts}|${rawBody}`);
  const keyBytes = b64ToBytes(env.TELNYX_PUBLIC_KEY);
  for (const algo of [{ name: 'Ed25519' }, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }]) {
    try {
      const key = await crypto.subtle.importKey('raw', keyBytes, algo, false, ['verify']);
      return await crypto.subtle.verify(algo, key, b64ToBytes(sig), data);
    } catch { /* try next */ }
  }
  return false;
}
