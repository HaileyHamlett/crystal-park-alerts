// Staff authentication: PBKDF2 password hashes + session cookies stored in D1
import { b64url, b64ToBytes, randomToken, getCookie, HttpError } from './util.js';

// Kept modest so a login fits inside the Workers free-plan CPU budget.
const ITERATIONS = 10000;
const SESSION_DAYS = 30;
export const COOKIE = 'cp_session';

export async function hashPassword(password, saltB64) {
  const salt = saltB64 ? b64ToBytes(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS }, key, 256);
  return { hash: b64url(bits), salt: b64url(salt) };
}

export async function verifyPassword(password, staff) {
  const { hash } = await hashPassword(password, staff.salt);
  // constant-time-ish compare
  if (hash.length !== staff.pw_hash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ staff.pw_hash.charCodeAt(i);
  return diff === 0;
}

export async function createSession(env, staffId) {
  const token = randomToken(32);
  await env.DB.prepare(`INSERT INTO sessions (token, staff_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`)
    .bind(token, staffId).run();
  return token;
}

export const sessionCookie = (token, secure = true) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`;

export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;

export async function currentStaff(request, env) {
  const token = getCookie(request, COOKIE);
  if (!token) return null;
  return env.DB.prepare(
    `SELECT s.id, s.email, s.name, s.role FROM sessions x JOIN staff s ON s.id = x.staff_id
     WHERE x.token = ? AND x.expires_at > datetime('now') AND s.active = 1`
  ).bind(token).first();
}

const RANK = { clerk: 1, emergency: 2, admin: 3 };

export async function requireStaff(request, env, minRole = 'clerk') {
  const staff = await currentStaff(request, env);
  if (!staff) throw new HttpError(401, 'Please log in');
  if ((RANK[staff.role] || 0) < RANK[minRole]) throw new HttpError(403, 'Your role is not allowed to do this');
  return staff;
}

export const audit = (env, staffId, action, detail) =>
  env.DB.prepare('INSERT INTO audit_log (staff_id, action, detail) VALUES (?, ?, ?)')
    .bind(staffId ?? null, action, typeof detail === 'string' ? detail : JSON.stringify(detail ?? null)).run();
