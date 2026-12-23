// Crystal Park Package & Emergency Notification System
// Cloudflare Worker: API + static site + 1-minute cron queue runner
import { json, err, HttpError, readJson, normalizePhone, randomToken, joinCode, smsSegments, placeholders } from './util.js';
import { hashPassword, verifyPassword, createSession, sessionCookie, clearCookie, currentStaff, requireStaff, audit, COOKIE } from './auth.js';
import { smsLive, pushLive, verifyTelnyxSignature } from './providers.js';
import { runQueue, queueDepth } from './queue.js';
import { getCookie } from './util.js';

const ALERT_PREFIX = 'Crystal Park HOA ALERT: ';
const OPTIN_TEXT = 'Crystal Park HOA: Reply YES to get emergency text alerts. Msg & data rates may apply. Reply STOP to opt out, HELP for help.';
const OPTIN_CONFIRM = 'Crystal Park HOA: You are signed up for emergency text alerts. Reply STOP to opt out.';

// ---------------- router ----------------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return serveStatic(request, env, url);
    for (const r of routes) {
      if (r.method !== request.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      try {
        return await r.handler({ request, env, ctx, url, params });
      } catch (e) {
        if (e instanceof HttpError) return err(e.status, e.message);
        console.error(e);
        return err(500, 'Server error: ' + e.message);
      }
    }
    return err(404, 'Not found');
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      await runQueue(env);
      await env.DB.prepare(`DELETE FROM sessions WHERE expires_at < datetime('now')`).run();
    })());
  },
};

async function serveStatic(request, env, url) {
  // Per-resident manifest so "Add to Home Screen" on iPhone opens their personal page
  if (url.pathname === '/manifest.webmanifest') {
    const t = url.searchParams.get('t');
    const start = t ? `/me?t=${encodeURIComponent(t)}` : '/me';
    return new Response(JSON.stringify({
      name: 'Crystal Park Alerts', short_name: 'Crystal Park', start_url: start, scope: '/', display: 'standalone',
      background_color: '#ffffff', theme_color: '#2f6f5e',
      icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }],
    }), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' } });
  }
  // Friendly paths -> html files
  const map = { '/': '/index.html', '/staff': '/staff.html', '/join': '/join.html', '/me': '/me.html' };
  if (map[url.pathname]) {
    const u = new URL(request.url);
    u.pathname = map[url.pathname];
    return env.ASSETS.fetch(new Request(u, request));
  }
  return env.ASSETS.fetch(request);
}

const kick = (ctx, env) => ctx.waitUntil(runQueue(env).catch((e) => console.error('queue', e)));

// ---------------- setup & auth ----------------

route('GET', '/api/status', async ({ env }) => {
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM staff').first();
  return json({ needs_setup: n === 0, sms_live: smsLive(env), push_live: pushLive(env), vapid_public_key: env.VAPID_PUBLIC_KEY || null });
});

// Creates the first admin. Only works while there are no staff accounts.
route('POST', '/api/setup', async ({ request, env }) => {
  const b = await readJson(request);
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM staff').first();
  if (n > 0) throw new HttpError(403, 'Setup already completed');
  if (env.SETUP_KEY && b.setup_key !== env.SETUP_KEY) throw new HttpError(403, 'Wrong setup key');
  if (!b.email || !b.name || !b.password || b.password.length < 10) throw new HttpError(400, 'Name, email and a password of at least 10 characters are required');
  const { hash, salt } = await hashPassword(b.password);
  const r = await env.DB.prepare(`INSERT INTO staff (email, name, role, pw_hash, salt) VALUES (?, ?, 'admin', ?, ?) RETURNING id`)
    .bind(b.email.toLowerCase().trim(), b.name.trim(), hash, salt).first();
  await audit(env, r.id, 'setup', 'first admin created');
  return json({ ok: true });
});

route('POST', '/api/login', async ({ request, env, url }) => {
  const b = await readJson(request);
  const staff = await env.DB.prepare('SELECT * FROM staff WHERE email = ? AND active = 1').bind(String(b.email || '').toLowerCase().trim()).first();
  if (!staff || !(await verifyPassword(String(b.password || ''), staff))) {
    await audit(env, null, 'login_failed', b.email);
    throw new HttpError(401, 'Wrong email or password');
  }
  const token = await createSession(env, staff.id);
  await audit(env, staff.id, 'login', null);
  return json({ ok: true, staff: { id: staff.id, name: staff.name, email: staff.email, role: staff.role } }, 200, {
    'set-cookie': sessionCookie(token, url.protocol === 'https:'),
  });
});

route('POST', '/api/logout', async ({ request, env }) => {
  const token = getCookie(request, COOKIE);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
});

route('GET', '/api/me', async ({ request, env }) => {
  const staff = await currentStaff(request, env);
  if (!staff) throw new HttpError(401, 'Please log in');
  return json({ staff, sms_live: smsLive(env), push_live: pushLive(env) });
});

// ---------------- staff management (admin) ----------------

route('GET', '/api/staff', async ({ request, env }) => {
  await requireStaff(request, env, 'admin');
  const { results } = await env.DB.prepare('SELECT id, email, name, role, active, created_at FROM staff ORDER BY name').all();
  return json({ staff: results });
});

route('POST', '/api/staff', async ({ request, env }) => {
  const me = await requireStaff(request, env, 'admin');
  const b = await readJson(request);
  if (!['clerk', 'emergency', 'admin'].includes(b.role)) throw new HttpError(400, 'Role must be clerk, emergency or admin');
  if (!b.email || !b.name || !b.password || b.password.length < 10) throw new HttpError(400, 'Name, email and a password of at least 10 characters are required');
  const { hash, salt } = await hashPassword(b.password);
  await env.DB.prepare('INSERT INTO staff (email, name, role, pw_hash, salt) VALUES (?, ?, ?, ?, ?)')
    .bind(b.email.toLowerCase().trim(), b.name.trim(), b.role, hash, salt).run();
  await audit(env, me.id, 'staff_add', { email: b.email, role: b.role });
  return json({ ok: true });
});

route('PUT', '/api/staff/:id', async ({ request, env, params }) => {
  const me = await requireStaff(request, env, 'admin');
  const b = await readJson(request);
  if (b.role && !['clerk', 'emergency', 'admin'].includes(b.role)) throw new HttpError(400, 'Bad role');
  if (b.password) {
    if (b.password.length < 10) throw new HttpError(400, 'Password must be at least 10 characters');
    const { hash, salt } = await hashPassword(b.password);
    await env.DB.prepare('UPDATE staff SET pw_hash=?, salt=? WHERE id=?').bind(hash, salt, params.id).run();
    await env.DB.prepare('DELETE FROM sessions WHERE staff_id=?').bind(params.id).run();
  }
  if (b.role) await env.DB.prepare('UPDATE staff SET role=? WHERE id=?').bind(b.role, params.id).run();
  if (b.active !== undefined) {
    await env.DB.prepare('UPDATE staff SET active=? WHERE id=?').bind(b.active ? 1 : 0, params.id).run();
    if (!b.active) await env.DB.prepare('DELETE FROM sessions WHERE staff_id=?').bind(params.id).run();
  }
  await audit(env, me.id, 'staff_update', { id: params.id, role: b.role, active: b.active, password: Boolean(b.password) });
  return json({ ok: true });
});

// ---------------- households & residents ----------------

async function householdsWithResidents(env, ids) {
  if (!ids.length) return [];
  const ph = placeholders(ids.length);
  const [hh, rs, pk] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM households WHERE id IN (${ph}) ORDER BY address`).bind(...ids),
    env.DB.prepare(
      `SELECT r.id, r.household_id, r.first_name, r.last_name, r.phone, r.email, r.sms_opt_in, r.consent_source, r.opted_out_at,
              (SELECT COUNT(*) FROM push_subscriptions p WHERE p.resident_id = r.id) AS push_devices
       FROM residents r WHERE r.active = 1 AND r.household_id IN (${ph}) ORDER BY r.last_name, r.first_name`
    ).bind(...ids),
    env.DB.prepare(`SELECT household_id, COUNT(*) AS n FROM packages WHERE picked_up_at IS NULL AND household_id IN (${ph}) GROUP BY household_id`).bind(...ids),
  ]);
  const open = new Map(pk.results.map((r) => [r.household_id, r.n]));
  return hh.results.map((h) => ({
    ...h,
    open_packages: open.get(h.id) || 0,
    residents: rs.results.filter((r) => r.household_id === h.id),
  }));
}

route('GET', '/api/search', async ({ request, env, url }) => {
  await requireStaff(request, env);
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 2) return json({ households: [] });
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT h.id FROM households h LEFT JOIN residents r ON r.household_id = h.id AND r.active = 1
     WHERE h.active = 1 AND (r.last_name LIKE ? OR r.first_name || ' ' || r.last_name LIKE ? OR h.address LIKE ? OR h.lot = ?)
     LIMIT 25`
  ).bind(`${q}%`, `%${q}%`, `%${q}%`, q).all();
  return json({ households: await householdsWithResidents(env, results.map((r) => r.id)) });
});

route('GET', '/api/households', async ({ request, env }) => {
  await requireStaff(request, env);
  const { results } = await env.DB.prepare(
    `SELECT h.*, (SELECT COUNT(*) FROM residents r WHERE r.household_id = h.id AND r.active = 1) AS resident_count
     FROM households h WHERE h.active = 1 ORDER BY h.street, h.address`
  ).all();
  return json({ households: results });
});

route('GET', '/api/households/:id', async ({ request, env, params }) => {
  await requireStaff(request, env);
  const [h] = await householdsWithResidents(env, [Number(params.id)]);
  if (!h) throw new HttpError(404, 'Household not found');
  const { results: packages } = await env.DB.prepare(
    `SELECT * FROM packages WHERE household_id = ? ORDER BY picked_up_at IS NOT NULL, logged_at DESC LIMIT 30`
  ).bind(h.id).all();
  return json({ household: h, packages });
});

route('POST', '/api/households', async ({ request, env }) => {
  const me = await requireStaff(request, env, 'admin');
  const b = await readJson(request);
  if (!b.address) throw new HttpError(400, 'Address is required');
  const h = await env.DB.prepare('INSERT INTO households (address, street, lot, join_code) VALUES (?, ?, ?, ?) RETURNING *')
    .bind(b.address.trim(), (b.street || '').trim() || null, (b.lot || '').trim() || null, joinCode()).first();
  await audit(env, me.id, 'household_add', b.address);
  return json({ household: h });
});

route('PUT', '/api/households/:id', async ({ request, env, params }) => {
  const me = await requireStaff(request, env, 'admin');
  const b = await readJson(request);
  await env.DB.prepare('UPDATE households SET address=COALESCE(?,address), street=COALESCE(?,street), lot=COALESCE(?,lot), active=COALESCE(?,active) WHERE id=?')
    .bind(b.address ?? null, b.street ?? null, b.lot ?? null, b.active === undefined ? null : (b.active ? 1 : 0), params.id).run();
  await audit(env, me.id, 'household_update', { id: params.id, ...b });
  return json({ ok: true });
});

route('POST', '/api/households/:id/new-code', async ({ request, env, params }) => {
  const me = await requireStaff(request, env, 'admin');
  const code = joinCode();
  await env.DB.prepare('UPDATE households SET join_code=? WHERE id=?').bind(code, params.id).run();
  await audit(env, me.id, 'household_new_code', params.id);
  return json({ join_code: code });
});

async function addResident(env, ctx, { household_id, first_name, last_name, phone, email, paper_consent }, sendOptin) {
  if (!first_name || !last_name) throw new HttpError(400, 'First and last name are required');
  const e164 = phone ? normalizePhone(phone) : null;
  if (phone && !e164) throw new HttpError(400, 'Phone number looks invalid. Use a 10-digit US number.');
  const consent = paper_consent ? 1 : 0;
  const r = await env.DB.prepare(
    `INSERT INTO residents (household_id, first_name, last_name, phone, email, sms_opt_in, consent_source, consent_at, token)
     VALUES (?, ?, ?, ?, ?, ?, ?, CASE WHEN ?=1 THEN datetime('now') END, ?) RETURNING *`
  ).bind(household_id, first_name.trim(), last_name.trim(), e164, email?.trim() || null, consent, consent ? 'paper-form' : null, consent, randomToken()).first();

  if (e164 && sendOptin && !consent) {
    // Is this number already confirmed (e.g. shared phone)? Then just copy consent.
    const existing = await env.DB.prepare(`SELECT 1 FROM residents WHERE phone=? AND sms_opt_in=1 AND opted_out_at IS NULL AND id<>?`).bind(e164, r.id).first();
    if (existing) {
      await env.DB.prepare(`UPDATE residents SET sms_opt_in=1, consent_source='shared-number', consent_at=datetime('now') WHERE id=?`).bind(r.id).run();
    } else {
      await env.DB.prepare(`INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind) VALUES (?, 'sms', ?, ?, 7, 'optin')`)
        .bind(r.id, e164, OPTIN_TEXT).run();
      kick(ctx, env);
    }
  }
  return r;
}

route('POST', '/api/residents', async ({ request, env, ctx }) => {
  const me = await requireStaff(request, env);
  const b = await readJson(request);
  const h = await env.DB.prepare('SELECT id FROM households WHERE id=?').bind(b.household_id).first();
  if (!h) throw new HttpError(400, 'Household not found');
  const r = await addResident(env, ctx, b, b.send_optin !== false);
  await audit(env, me.id, 'resident_add', { id: r.id, household_id: b.household_id });
  return json({ resident: r });
});

route('PUT', '/api/residents/:id', async ({ request, env, ctx, params }) => {
  const me = await requireStaff(request, env);
  const b = await readJson(request);
  const cur = await env.DB.prepare('SELECT * FROM residents WHERE id=?').bind(params.id).first();
  if (!cur) throw new HttpError(404, 'Resident not found');
  let phone = cur.phone;
  if (b.phone !== undefined) {
    phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) throw new HttpError(400, 'Phone number looks invalid');
  }
  const phoneChanged = phone !== cur.phone;
  await env.DB.prepare(
    `UPDATE residents SET first_name=?, last_name=?, email=?, phone=?,
       sms_opt_in = CASE WHEN ? THEN 0 ELSE sms_opt_in END,
       consent_source = CASE WHEN ? THEN NULL ELSE consent_source END,
       active = ? WHERE id=?`
  ).bind(b.first_name ?? cur.first_name, b.last_name ?? cur.last_name, b.email ?? cur.email, phone,
    phoneChanged ? 1 : 0, phoneChanged ? 1 : 0, b.active === undefined ? cur.active : (b.active ? 1 : 0), params.id).run();
  if (phoneChanged && phone) {
    await env.DB.prepare(`INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind) VALUES (?, 'sms', ?, ?, 7, 'optin')`)
      .bind(cur.id, phone, OPTIN_TEXT).run();
    kick(ctx, env);
  }
  await audit(env, me.id, 'resident_update', { id: params.id, ...b });
  return json({ ok: true });
});

// Staff records that a signed paper consent form is on file
route('POST', '/api/residents/:id/consent', async ({ request, env, params }) => {
  const me = await requireStaff(request, env);
  await env.DB.prepare(`UPDATE residents SET sms_opt_in=1, consent_source='paper-form', consent_at=datetime('now'), opted_out_at=NULL WHERE id=? AND phone IS NOT NULL`)
    .bind(params.id).run();
  await audit(env, me.id, 'consent_paper', params.id);
  return json({ ok: true });
});

route('POST', '/api/residents/:id/resend-optin', async ({ request, env, ctx, params }) => {
  const me = await requireStaff(request, env);
  const r = await env.DB.prepare('SELECT * FROM residents WHERE id=?').bind(params.id).first();
  if (!r?.phone) throw new HttpError(400, 'No phone number on file');
  await env.DB.prepare(`INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind) VALUES (?, 'sms', ?, ?, 7, 'optin')`).bind(r.id, r.phone, OPTIN_TEXT).run();
  kick(ctx, env);
  await audit(env, me.id, 'optin_resend', params.id);
  return json({ ok: true });
});

route('GET', '/api/residents/:id/link', async ({ request, env, params, url }) => {
  await requireStaff(request, env);
  const r = await env.DB.prepare('SELECT token FROM residents WHERE id=?').bind(params.id).first();
  if (!r) throw new HttpError(404, 'Not found');
  return json({ url: `${url.origin}/me?t=${r.token}` });
});

// CSV import: address,street,lot,first_name,last_name,phone,email,paper_consent
route('POST', '/api/import', async ({ request, env, ctx }) => {
  const me = await requireStaff(request, env, 'admin');
  const b = await readJson(request);
  const lines = String(b.csv || '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) throw new HttpError(400, 'CSV is empty');
  const parse = (line) => {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
    }
    out.push(cur); return out.map((s) => s.trim());
  };
  let header = parse(lines[0]).map((h) => h.toLowerCase());
  const hasHeader = header.includes('address');
  if (!hasHeader) header = ['address', 'street', 'lot', 'first_name', 'last_name', 'phone', 'email', 'paper_consent'];
  const rows = (hasHeader ? lines.slice(1) : lines).map((l) => Object.fromEntries(parse(l).map((v, i) => [header[i], v])));

  const { results: existing } = await env.DB.prepare('SELECT id, address FROM households').all();
  const byAddr = new Map(existing.map((h) => [h.address.toLowerCase(), h.id]));
  let households = 0, residents = 0; const errors = [];
  for (const [i, row] of rows.entries()) {
    try {
      if (!row.address) throw new Error('missing address');
      let hid = byAddr.get(row.address.toLowerCase());
      if (!hid) {
        const h = await env.DB.prepare('INSERT INTO households (address, street, lot, join_code) VALUES (?, ?, ?, ?) RETURNING id')
          .bind(row.address, row.street || null, row.lot || null, joinCode()).first();
        hid = h.id; byAddr.set(row.address.toLowerCase(), hid); households++;
      }
      if (row.first_name && row.last_name) {
        const consent = /^(y|yes|1|true)$/i.test(row.paper_consent || '');
        await addResident(env, ctx, { household_id: hid, first_name: row.first_name, last_name: row.last_name, phone: row.phone, email: row.email, paper_consent: consent }, Boolean(b.send_optin));
        residents++;
      }
    } catch (e) { errors.push(`Row ${i + 1}: ${e.message}`); }
  }
  await audit(env, me.id, 'import', { households, residents, errors: errors.length });
  return json({ households, residents, errors });
});

// ---------------- packages ----------------

route('POST', '/api/packages', async ({ request, env, ctx }) => {
  const me = await requireStaff(request, env);
  const b = await readJson(request);
  const h = await env.DB.prepare('SELECT * FROM households WHERE id=? AND active=1').bind(b.household_id).first();
  if (!h) throw new HttpError(400, 'Household not found');
  const pieces = Math.max(1, Number(b.pieces) || 1);
  const p = await env.DB.prepare(
    'INSERT INTO packages (household_id, carrier, tracking, pieces, shelf, notes, logged_by) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *'
  ).bind(h.id, b.carrier || null, b.tracking || null, pieces, b.shelf || null, b.notes || null, me.id).first();

  const title = 'You have a package';
  const body = 'A package is ready for pickup at the Crystal Park office.';

  const stmts = [
    env.DB.prepare(`INSERT INTO notices (resident_id, kind, title, body, package_id) SELECT id, 'package', ?, ?, ? FROM residents WHERE household_id=? AND active=1`)
      .bind(title, body, p.id, h.id),
    env.DB.prepare(
      `INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind, package_id)
       SELECT p.resident_id, 'push', p.id, ?, 5, 'package', ? FROM push_subscriptions p JOIN residents r ON r.id=p.resident_id
       WHERE r.household_id=? AND r.active=1`
    ).bind(body, p.id, h.id),
  ];
  // Optional: SMS for residents who have no push device (off by default to keep costs at $0)
  if (String(env.PACKAGE_SMS_FALLBACK) === 'true') {
    stmts.push(env.DB.prepare(
      `INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind, package_id)
       SELECT MIN(r.id), 'sms', r.phone, ?, 5, 'package', ? FROM residents r
       WHERE r.household_id=? AND r.active=1 AND r.sms_opt_in=1 AND r.opted_out_at IS NULL AND r.phone IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM push_subscriptions s WHERE s.resident_id=r.id)
       GROUP BY r.phone`
    ).bind(`Crystal Park HOA: ${body}`, p.id, h.id));
  }
  await env.DB.batch(stmts);
  const counts = await env.DB.prepare(
    `SELECT SUM(channel='push') AS push, SUM(channel='sms') AS sms FROM messages WHERE package_id=?`
  ).bind(p.id).first();
  const residents = await env.DB.prepare('SELECT COUNT(*) AS n FROM residents WHERE household_id=? AND active=1').bind(h.id).first();
  kick(ctx, env);
  await audit(env, me.id, 'package_log', { package_id: p.id, household_id: h.id });
  return json({ package: p, notified: { push_devices: counts.push || 0, sms: counts.sms || 0, residents: residents.n } });
});

route('GET', '/api/packages', async ({ request, env, url }) => {
  await requireStaff(request, env);
  const open = url.searchParams.get('open') !== '0';
  const { results } = await env.DB.prepare(
    `SELECT p.*, h.address, s.name AS logged_by_name,
       (SELECT COUNT(*) FROM messages m WHERE m.package_id=p.id) AS notifications,
       (SELECT COUNT(*) FROM messages m WHERE m.package_id=p.id AND m.status='failed') AS failed
     FROM packages p JOIN households h ON h.id=p.household_id LEFT JOIN staff s ON s.id=p.logged_by
     WHERE ${open ? 'p.picked_up_at IS NULL' : 'p.picked_up_at IS NOT NULL'}
     ORDER BY ${open ? 'p.logged_at ASC' : 'p.picked_up_at DESC'} LIMIT 300`
  ).all();
  return json({ packages: results });
});

route('POST', '/api/packages/:id/pickup', async ({ request, env, params }) => {
  const me = await requireStaff(request, env);
  const b = await readJson(request);
  await env.DB.prepare(`UPDATE packages SET picked_up_at=datetime('now'), picked_up_by=? WHERE id=? AND picked_up_at IS NULL`)
    .bind(b.picked_up_by || null, params.id).run();
  await audit(env, me.id, 'package_pickup', { id: params.id, by: b.picked_up_by });
  return json({ ok: true });
});

route('POST', '/api/packages/:id/undo-pickup', async ({ request, env, params }) => {
  const me = await requireStaff(request, env);
  await env.DB.prepare(`UPDATE packages SET picked_up_at=NULL, picked_up_by=NULL WHERE id=?`).bind(params.id).run();
  await audit(env, me.id, 'package_undo_pickup', params.id);
  return json({ ok: true });
});

// ---------------- groups ----------------

route('GET', '/api/groups', async ({ request, env }) => {
  await requireStaff(request, env);
  const [g, s] = await env.DB.batch([
    env.DB.prepare(`SELECT g.id, g.name, COUNT(m.household_id) AS households FROM groups g LEFT JOIN group_members m ON m.group_id=g.id GROUP BY g.id ORDER BY g.name`),
    env.DB.prepare(`SELECT street, COUNT(*) AS households FROM households WHERE active=1 AND street IS NOT NULL GROUP BY street ORDER BY street`),
  ]);
  return json({ groups: g.results, streets: s.results });
});

route('POST', '/api/groups', async ({ request, env }) => {
  const me = await requireStaff(request, env, 'emergency');
  const b = await readJson(request);
  if (!b.name) throw new HttpError(400, 'Group name is required');
  const g = await env.DB.prepare('INSERT INTO groups (name) VALUES (?) RETURNING *').bind(b.name.trim()).first();
  await audit(env, me.id, 'group_add', b.name);
  return json({ group: g });
});

route('GET', '/api/groups/:id', async ({ request, env, params }) => {
  await requireStaff(request, env);
  const { results } = await env.DB.prepare(
    `SELECT h.id, h.address, h.street FROM group_members m JOIN households h ON h.id=m.household_id WHERE m.group_id=? ORDER BY h.address`
  ).bind(params.id).all();
  return json({ households: results });
});

route('PUT', '/api/groups/:id', async ({ request, env, params }) => {
  const me = await requireStaff(request, env, 'emergency');
  const b = await readJson(request);
  const stmts = [];
  for (const hid of b.add || []) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO group_members (group_id, household_id) VALUES (?, ?)').bind(params.id, hid));
  for (const hid of b.remove || []) stmts.push(env.DB.prepare('DELETE FROM group_members WHERE group_id=? AND household_id=?').bind(params.id, hid));
  if (b.name) stmts.push(env.DB.prepare('UPDATE groups SET name=? WHERE id=?').bind(b.name, params.id));
  if (stmts.length) await env.DB.batch(stmts);
  await audit(env, me.id, 'group_update', { id: params.id, add: b.add?.length || 0, remove: b.remove?.length || 0 });
  return json({ ok: true });
});

route('DELETE', '/api/groups/:id', async ({ request, env, params }) => {
  const me = await requireStaff(request, env, 'emergency');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM group_members WHERE group_id=?').bind(params.id),
    env.DB.prepare('DELETE FROM groups WHERE id=?').bind(params.id),
  ]);
  await audit(env, me.id, 'group_delete', params.id);
  return json({ ok: true });
});

// ---------------- emergency broadcasts ----------------

// Builds "household is targeted" SQL for a target spec
function targetSql(target) {
  if (!target || target.all) return { sql: 'SELECT id FROM households WHERE active=1', args: [] };
  const groups = (target.groups || []).map(Number).filter(Boolean);
  const streets = (target.streets || []).filter(Boolean);
  const households = (target.households || []).map(Number).filter(Boolean);
  if (!groups.length && !streets.length && !households.length) throw new HttpError(400, 'Choose at least one group, street or household');
  const parts = [], args = [];
  if (streets.length) { parts.push(`street IN (${placeholders(streets.length)})`); args.push(...streets); }
  if (groups.length) { parts.push(`id IN (SELECT household_id FROM group_members WHERE group_id IN (${placeholders(groups.length)}))`); args.push(...groups); }
  if (households.length) { parts.push(`id IN (${placeholders(households.length)})`); args.push(...households); }
  return { sql: `SELECT id FROM households WHERE active=1 AND (${parts.join(' OR ')})`, args };
}

async function previewCounts(env, target) {
  const t = targetSql(target);
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM (${t.sql})) AS households,
       (SELECT COUNT(*) FROM residents r WHERE r.active=1 AND r.household_id IN (${t.sql})) AS residents,
       (SELECT COUNT(DISTINCT r.phone) FROM residents r WHERE r.active=1 AND r.household_id IN (${t.sql})
          AND r.sms_opt_in=1 AND r.opted_out_at IS NULL AND r.phone IS NOT NULL) AS sms_numbers,
       (SELECT COUNT(*) FROM push_subscriptions p JOIN residents r ON r.id=p.resident_id WHERE r.active=1 AND r.household_id IN (${t.sql})) AS push_devices,
       (SELECT COUNT(*) FROM residents r WHERE r.active=1 AND r.household_id IN (${t.sql})
          AND NOT (r.sms_opt_in=1 AND r.opted_out_at IS NULL AND r.phone IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.resident_id=r.id)) AS unreachable`
  ).bind(...t.args, ...t.args, ...t.args, ...t.args, ...t.args).first();
  return row;
}

route('POST', '/api/broadcasts/preview', async ({ request, env }) => {
  await requireStaff(request, env, 'emergency');
  const b = await readJson(request);
  const counts = await previewCounts(env, b.target);
  const text = ALERT_PREFIX + (b.body || '');
  const seg = smsSegments(text);
  const perSegment = Number(env.SMS_COST_PER_SEGMENT || 0.0097);
  return json({ ...counts, sms_text: text, segments: seg, est_cost: +(counts.sms_numbers * seg.segments * perSegment).toFixed(2) });
});

route('POST', '/api/broadcasts', async ({ request, env, ctx }) => {
  const me = await requireStaff(request, env, 'emergency');
  const b = await readJson(request);
  if (!b.title?.trim() || !b.body?.trim()) throw new HttpError(400, 'Title and message are required');
  if (b.confirm !== 'SEND') throw new HttpError(400, 'Type SEND to confirm');
  const full = await env.DB.prepare('SELECT * FROM staff WHERE id=?').bind(me.id).first();
  if (!(await verifyPassword(String(b.password || ''), full))) throw new HttpError(403, 'Password is incorrect. Broadcast NOT sent.');

  const t = targetSql(b.target);
  const smsText = ALERT_PREFIX + b.body.trim();
  const bc = await env.DB.prepare('INSERT INTO broadcasts (title, body, target, created_by) VALUES (?, ?, ?, ?) RETURNING *')
    .bind(b.title.trim(), b.body.trim(), JSON.stringify(b.target || { all: true }), me.id).first();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO notices (resident_id, kind, title, body, broadcast_id)
       SELECT r.id, 'emergency', ?, ?, ? FROM residents r WHERE r.active=1 AND r.household_id IN (${t.sql})`
    ).bind(b.title.trim(), b.body.trim(), bc.id, ...t.args),
    // SMS: one per unique opted-in phone number, priority 1
    env.DB.prepare(
      `INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind, broadcast_id)
       SELECT MIN(r.id), 'sms', r.phone, ?, 1, 'emergency', ? FROM residents r
       WHERE r.active=1 AND r.household_id IN (${t.sql}) AND r.sms_opt_in=1 AND r.opted_out_at IS NULL AND r.phone IS NOT NULL
       GROUP BY r.phone`
    ).bind(smsText, bc.id, ...t.args),
    // Push: every subscribed device, priority 1
    env.DB.prepare(
      `INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind, broadcast_id)
       SELECT p.resident_id, 'push', p.id, ?, 1, 'emergency', ? FROM push_subscriptions p JOIN residents r ON r.id=p.resident_id
       WHERE r.active=1 AND r.household_id IN (${t.sql})`
    ).bind(b.body.trim(), bc.id, ...t.args),
  ]);
  const c = await env.DB.prepare(`SELECT SUM(channel='sms') AS sms, SUM(channel='push') AS push FROM messages WHERE broadcast_id=?`).bind(bc.id).first();
  await env.DB.prepare('UPDATE broadcasts SET sms_count=?, push_count=? WHERE id=?').bind(c.sms || 0, c.push || 0, bc.id).run();
  kick(ctx, env);
  await audit(env, me.id, 'broadcast_send', { id: bc.id, title: b.title, target: b.target, sms: c.sms, push: c.push });
  return json({ broadcast: { ...bc, sms_count: c.sms || 0, push_count: c.push || 0 } });
});

route('GET', '/api/broadcasts', async ({ request, env }) => {
  await requireStaff(request, env);
  const { results } = await env.DB.prepare(
    `SELECT b.*, s.name AS created_by_name,
       (SELECT COUNT(*) FROM messages m WHERE m.broadcast_id=b.id AND m.channel='sms' AND m.status='delivered') AS sms_delivered,
       (SELECT COUNT(*) FROM messages m WHERE m.broadcast_id=b.id AND m.status='failed') AS failed
     FROM broadcasts b LEFT JOIN staff s ON s.id=b.created_by ORDER BY b.id DESC LIMIT 100`
  ).all();
  return json({ broadcasts: results });
});

route('GET', '/api/broadcasts/:id', async ({ request, env, params }) => {
  await requireStaff(request, env);
  const bc = await env.DB.prepare('SELECT b.*, s.name AS created_by_name FROM broadcasts b LEFT JOIN staff s ON s.id=b.created_by WHERE b.id=?').bind(params.id).first();
  if (!bc) throw new HttpError(404, 'Broadcast not found');
  const [summary, recipients] = await env.DB.batch([
    env.DB.prepare(`SELECT channel, status, COUNT(*) AS n FROM messages WHERE broadcast_id=? GROUP BY channel, status`).bind(params.id),
    env.DB.prepare(
      `SELECT m.id, m.channel, m.to_addr, m.status, m.error, m.attempts, m.sent_at, m.delivered_at,
              r.first_name, r.last_name, h.address
       FROM messages m LEFT JOIN residents r ON r.id=m.resident_id LEFT JOIN households h ON h.id=r.household_id
       WHERE m.broadcast_id=? ORDER BY CASE m.status WHEN 'failed' THEN 0 WHEN 'queued' THEN 1 WHEN 'sending' THEN 2 WHEN 'sent' THEN 3 ELSE 4 END, h.address`
    ).bind(params.id),
  ]);
  const totals = { sms: {}, push: {} };
  for (const r of summary.results) totals[r.channel][r.status] = r.n;
  // Hide raw push subscription ids
  const list = recipients.results.map((r) => ({ ...r, to_addr: r.channel === 'push' ? 'push device' : r.to_addr }));
  return json({ broadcast: bc, totals, recipients: list, ...(await queueDepth(env)) });
});

route('POST', '/api/broadcasts/:id/retry', async ({ request, env, ctx, params }) => {
  const me = await requireStaff(request, env, 'emergency');
  const r = await env.DB.prepare(
    `UPDATE messages SET status='queued', attempts=0, error=NULL, next_attempt_at=datetime('now') WHERE broadcast_id=? AND status='failed' AND channel='sms'`
  ).bind(params.id).run();
  kick(ctx, env);
  await audit(env, me.id, 'broadcast_retry', { id: params.id, count: r.meta.changes });
  return json({ requeued: r.meta.changes });
});

route('GET', '/api/broadcasts/:id/failed.csv', async ({ request, env, params }) => {
  await requireStaff(request, env);
  const { results } = await env.DB.prepare(
    `SELECT r.first_name, r.last_name, h.address, r.phone, r.email, m.channel, m.error FROM messages m
     JOIN residents r ON r.id=m.resident_id JOIN households h ON h.id=r.household_id
     WHERE m.broadcast_id=? AND m.status='failed' ORDER BY h.address`
  ).bind(params.id).all();
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = ['first_name,last_name,address,phone,email,channel,error', ...results.map((r) => [r.first_name, r.last_name, r.address, r.phone, r.email, r.channel, r.error].map(esc).join(','))].join('\n');
  return new Response(csv, { headers: { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="broadcast-${params.id}-failed.csv"` } });
});

// Residents that an emergency broadcast cannot reach (no SMS consent, no push)
route('GET', '/api/unreachable', async ({ request, env }) => {
  await requireStaff(request, env);
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.first_name, r.last_name, r.phone, r.email, r.opted_out_at, h.address FROM residents r JOIN households h ON h.id=r.household_id
     WHERE r.active=1 AND h.active=1 AND NOT (r.sms_opt_in=1 AND r.opted_out_at IS NULL AND r.phone IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.resident_id=r.id) ORDER BY h.address`
  ).all();
  return json({ residents: results });
});

// ---------------- queue & stats ----------------

route('POST', '/api/queue/run', async ({ request, env }) => {
  await requireStaff(request, env);
  return json(await runQueue(env));
});

route('GET', '/api/stats', async ({ request, env }) => {
  await requireStaff(request, env);
  const row = await env.DB.prepare(
    `SELECT
      (SELECT COUNT(*) FROM households WHERE active=1) AS households,
      (SELECT COUNT(*) FROM residents WHERE active=1) AS residents,
      (SELECT COUNT(*) FROM residents WHERE active=1 AND sms_opt_in=1 AND opted_out_at IS NULL AND phone IS NOT NULL) AS sms_ready,
      (SELECT COUNT(DISTINCT resident_id) FROM push_subscriptions) AS push_residents,
      (SELECT COUNT(*) FROM packages WHERE picked_up_at IS NULL) AS open_packages,
      (SELECT COUNT(*) FROM messages WHERE channel='sms' AND sent_at >= datetime('now','start of month')) AS sms_this_month,
      (SELECT COUNT(*) FROM messages WHERE channel='push' AND sent_at >= datetime('now','start of month')) AS push_this_month`
  ).first();
  return json({ ...row, ...(await queueDepth(env)), sms_live: smsLive(env), push_live: pushLive(env) });
});

route('GET', '/api/audit', async ({ request, env }) => {
  await requireStaff(request, env, 'admin');
  const { results } = await env.DB.prepare(`SELECT a.*, s.name FROM audit_log a LEFT JOIN staff s ON s.id=a.staff_id ORDER BY a.id DESC LIMIT 200`).all();
  return json({ entries: results });
});

// ---------------- residents (public, token-based) ----------------

async function residentByToken(env, token) {
  if (!token) throw new HttpError(401, 'Missing link token');
  const r = await env.DB.prepare(
    `SELECT r.*, h.address FROM residents r JOIN households h ON h.id=r.household_id WHERE r.token=? AND r.active=1`
  ).bind(token).first();
  if (!r) throw new HttpError(404, 'This link is not valid any more. Ask the office for a new one.');
  return r;
}

route('POST', '/api/join', async ({ request, env, ctx }) => {
  const b = await readJson(request);
  if (!b.consent) throw new HttpError(400, 'Please tick the consent box');
  const h = await env.DB.prepare('SELECT * FROM households WHERE join_code=? AND active=1').bind(String(b.code || '').trim().toUpperCase()).first();
  if (!h) throw new HttpError(400, 'That household code was not found. It is printed on your flyer, or ask the office.');
  const r = await addResident(env, ctx, { household_id: h.id, first_name: b.first_name, last_name: b.last_name, phone: b.phone, email: b.email }, true);
  await audit(env, null, 'resident_join', { id: r.id, household_id: h.id });
  return json({ token: r.token, address: h.address, sms_pending: Boolean(r.phone) });
});

route('GET', '/api/r/me', async ({ env, url }) => {
  const r = await residentByToken(env, url.searchParams.get('t'));
  const [pk, nt, ps] = await env.DB.batch([
    env.DB.prepare('SELECT id, carrier, pieces, shelf, logged_at FROM packages WHERE household_id=? AND picked_up_at IS NULL ORDER BY logged_at').bind(r.household_id),
    env.DB.prepare(`SELECT id, kind, title, body, created_at FROM notices WHERE resident_id=? ORDER BY id DESC LIMIT 20`).bind(r.id),
    env.DB.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE resident_id=?').bind(r.id),
  ]);
  return json({
    resident: { first_name: r.first_name, last_name: r.last_name, address: r.address, phone: r.phone, sms_opt_in: !!r.sms_opt_in, opted_out: !!r.opted_out_at },
    packages: pk.results, notices: nt.results, push_devices: ps.results[0].n, vapid_public_key: env.VAPID_PUBLIC_KEY || null,
  });
});

route('POST', '/api/r/subscribe', async ({ request, env }) => {
  const b = await readJson(request);
  const r = await residentByToken(env, b.t);
  const endpoint = b.subscription?.endpoint;
  if (!endpoint || !/^https:\/\//.test(endpoint)) throw new HttpError(400, 'Invalid push subscription');
  await env.DB.prepare(
    `INSERT INTO push_subscriptions (resident_id, endpoint, user_agent) VALUES (?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET resident_id=excluded.resident_id, user_agent=excluded.user_agent`
  ).bind(r.id, endpoint, (request.headers.get('user-agent') || '').slice(0, 200)).run();
  return json({ ok: true });
});

route('POST', '/api/r/unsubscribe', async ({ request, env }) => {
  const b = await readJson(request);
  const r = await residentByToken(env, b.t);
  await env.DB.prepare('DELETE FROM push_subscriptions WHERE resident_id=? AND endpoint=?').bind(r.id, b.endpoint || '').run();
  return json({ ok: true });
});

route('POST', '/api/r/test', async ({ request, env, ctx }) => {
  const b = await readJson(request);
  const r = await residentByToken(env, b.t);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO notices (resident_id, kind, title, body) VALUES (?, 'info', 'Test notification', 'Notifications are working. You will get package and emergency alerts here.')`).bind(r.id),
    env.DB.prepare(`INSERT INTO messages (resident_id, channel, to_addr, body, priority, kind) SELECT resident_id, 'push', id, 'test', 7, 'system' FROM push_subscriptions WHERE resident_id=?`).bind(r.id),
  ]);
  kick(ctx, env);
  return json({ ok: true });
});

// Called by the service worker when a push arrives. Returns unseen notices and marks them seen.
route('GET', '/api/r/inbox', async ({ env, url }) => {
  const r = await residentByToken(env, url.searchParams.get('t'));
  const { results } = await env.DB.prepare(
    `UPDATE notices SET seen_at=datetime('now') WHERE resident_id=? AND seen_at IS NULL AND created_at > datetime('now','-3 days')
     RETURNING id, kind, title, body, package_id, broadcast_id`
  ).bind(r.id).all();
  if (results.length) {
    // The device fetched it, so count those push messages as delivered
    await env.DB.prepare(
      `UPDATE messages SET status='delivered', delivered_at=datetime('now')
       WHERE channel='push' AND resident_id=? AND status='sent' AND sent_at > datetime('now','-3 days')`
    ).bind(r.id).run();
  }
  results.sort((a, b) => (a.kind === 'emergency' ? -1 : 0) - (b.kind === 'emergency' ? -1 : 0));
  return json({ notices: results });
});

// ---------------- Telnyx webhooks ----------------

route('POST', '/api/webhooks/telnyx', async ({ request, env, ctx, url }) => {
  const raw = await request.text();
  const sigOk = await verifyTelnyxSignature(env, request, raw);
  if (sigOk === false) return err(401, 'bad signature');
  if (sigOk === null && env.WEBHOOK_SECRET && url.searchParams.get('key') !== env.WEBHOOK_SECRET) return err(401, 'bad key');

  let evt;
  try { evt = JSON.parse(raw); } catch { return err(400, 'bad json'); }
  const type = evt?.data?.event_type;
  const p = evt?.data?.payload || {};

  if (type === 'message.sent') {
    await env.DB.prepare(`UPDATE messages SET status='sent' WHERE provider_id=? AND status IN ('sending','sent')`).bind(p.id).run();
  } else if (type === 'message.finalized') {
    const st = p.to?.[0]?.status;
    const e = p.errors?.[0];
    const error = e ? `${e.code || ''} ${e.title || ''} ${e.detail || ''}`.trim() : null;
    if (st === 'delivered') {
      await env.DB.prepare(`UPDATE messages SET status='delivered', delivered_at=datetime('now'), error=NULL WHERE provider_id=?`).bind(p.id).run();
    } else if (st === 'delivery_unconfirmed') {
      await env.DB.prepare(`UPDATE messages SET status='sent', error='carrier did not confirm delivery' WHERE provider_id=?`).bind(p.id).run();
    } else if (st) {
      await env.DB.prepare(`UPDATE messages SET status='failed', error=? WHERE provider_id=?`).bind(error || st, p.id).run();
    }
  } else if (type === 'message.received') {
    const from = normalizePhone(p.from?.phone_number);
    const word = String(p.text || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    if (from) {
      if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT'].includes(word)) {
        await env.DB.prepare(`UPDATE residents SET opted_out_at=datetime('now'), sms_opt_in=0 WHERE phone=?`).bind(from).run();
        await audit(env, null, 'sms_opt_out', from);
      } else if (['YES', 'Y', 'START', 'UNSTOP', 'OPTIN'].includes(word)) {
        const res = await env.DB.prepare(
          `UPDATE residents SET sms_opt_in=1, opted_out_at=NULL, consent_source='reply-yes', consent_at=datetime('now') WHERE phone=? AND active=1`
        ).bind(from).run();
        if (res.meta.changes) {
          await env.DB.prepare(`INSERT INTO messages (channel, to_addr, body, priority, kind) VALUES ('sms', ?, ?, 7, 'system')`).bind(from, OPTIN_CONFIRM).run();
          kick(ctx, env);
          await audit(env, null, 'sms_opt_in', from);
        }
      }
    }
  }
  return json({ ok: true });
});
