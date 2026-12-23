// Small shared helpers

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

export const err = (status, message) => json({ error: message }, status);

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const b64url = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const b64urlEncodeStr = (str) => b64url(new TextEncoder().encode(str));

export const b64ToBytes = (b64) => {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

export const randomToken = (bytes = 24) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

// Human-friendly join code (no 0/O/1/I confusion)
export const joinCode = () => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const r = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(r, (n) => alphabet[n % alphabet.length]).join('');
};

// Normalise US phone numbers to E.164 (+1XXXXXXXXXX). Returns null if invalid.
export const normalizePhone = (input) => {
  if (!input) return null;
  const raw = String(input).trim();
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 11 && digits.length <= 15) return '+' + digits;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return null;
};

// SMS segment estimate (GSM-7 vs UCS-2)
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXT = '^{}\\[~]|€';
export const smsSegments = (text) => {
  let gsm = true, len = 0;
  for (const ch of text) {
    if (GSM.includes(ch)) len += 1;
    else if (GSM_EXT.includes(ch)) len += 2;
    else { gsm = false; break; }
  }
  if (!gsm) {
    const n = [...text].length;
    return { encoding: 'UCS-2', chars: n, segments: n <= 70 ? 1 : Math.ceil(n / 67) };
  }
  return { encoding: 'GSM-7', chars: len, segments: len <= 160 ? 1 : Math.ceil(len / 153) };
};

export const readJson = async (request) => {
  try { return await request.json(); } catch { throw new HttpError(400, 'Invalid JSON body'); }
};

export const getCookie = (request, name) => {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
};

export const placeholders = (n) => Array(n).fill('?').join(',');
