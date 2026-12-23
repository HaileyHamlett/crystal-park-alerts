// Crystal Park staff portal (no framework, no build step)
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtPhone = (p) => (p && /^\+1\d{10}$/.test(p) ? `(${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8)}` : p || '');
const when = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');

let ME = null, SYS = {}, selectedHousehold = null, target = { all: true }, trackerTimer = null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.includes('/login')) { showAuth(); throw new Error(data.error || 'Please log in'); }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function toast(msg, ms = 2600) {
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function modal(html, cls = '') {
  $('#modalRoot').innerHTML = `<div class="modal-bg"><div class="modal ${cls}">${html}</div></div>`;
  return $('#modalRoot .modal');
}
const closeModal = () => ($('#modalRoot').innerHTML = '');

// ---------- auth ----------
async function showAuth() {
  $('#app').classList.add('hidden'); $('#auth').classList.remove('hidden');
  const st = await fetch('/api/status').then((r) => r.json()).catch(() => ({}));
  $('#setupForm').classList.toggle('hidden', !st.needs_setup);
  $('#loginForm').classList.toggle('hidden', !!st.needs_setup);
}
function authError(m) { const e = $('#authErr'); e.textContent = m; e.classList.remove('hidden'); }

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/login', { body: { email: $('#lemail').value, password: $('#lpw').value } }); boot(); }
  catch (x) { authError(x.message); }
});
$('#setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/setup', { body: { name: $('#sname').value, email: $('#semail').value, password: $('#spw').value, setup_key: $('#skey').value } });
    await api('/api/login', { body: { email: $('#semail').value, password: $('#spw').value } });
    boot();
  } catch (x) { authError(x.message); }
});
$('#logout').addEventListener('click', async () => { await api('/api/logout', { body: {} }).catch(() => {}); location.reload(); });

async function boot() {
  try { const d = await api('/api/me'); ME = d.staff; SYS = d; } catch { return showAuth(); }
  $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden');
  $('#who').textContent = `${ME.name} · ${ME.role}`;
  const canEmergency = ME.role !== 'clerk';
  $('[data-view=emergency]').classList.toggle('hidden', !canEmergency);
  $$('.admin-only').forEach((el) => el.classList.toggle('hidden', ME.role !== 'admin'));
  const banners = [];
  if (!SYS.sms_live) banners.push('<div class="banner warn"><b>Demo mode:</b> no real text messages are sent (Telnyx is not connected yet). Numbers ending in 0000 simulate a failure.</div>');
  if (!SYS.push_live) banners.push('<div class="banner warn"><b>Push notifications are off:</b> VAPID keys are not set yet. See the setup guide.</div>');
  $('#modeBanner').innerHTML = banners.join('');
  show('packages');
}

// ---------- navigation ----------
$('#nav').addEventListener('click', (e) => { const v = e.target.closest('button')?.dataset.view; if (v) show(v); });
function show(view) {
  clearInterval(trackerTimer);
  $$('main > section').forEach((s) => s.classList.toggle('hidden', s.id !== `view-${view}`));
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  ({ packages: loadPackagesView, emergency: loadEmergencyView, history: loadHistory, residents: loadResidentsView, settings: loadSettings }[view] || (() => {}))();
}

// ---------- packages ----------
async function loadPackagesView() { loadStats(); loadOpen(); $('#search').focus(); }

async function loadStats() {
  const s = await api('/api/stats');
  $('#stats').innerHTML = [
    ['Households', s.households], ['Residents', s.residents], ['Get emergency texts', s.sms_ready], ['Have push on', s.push_residents],
    ['Packages waiting', s.open_packages], ['Texts this month', s.sms_this_month],
  ].map(([k, v]) => `<div class="stat"><span class="small muted">${k}</span><b>${v ?? 0}</b></div>`).join('');
}

let searchTimer;
$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $('#search').value.trim();
    if (q.length < 2) { $('#results').innerHTML = ''; return; }
    const { households } = await api(`/api/search?q=${encodeURIComponent(q)}`);
    $('#results').innerHTML = households.length ? households.map(householdResult).join('') : '<p class="muted">No match. Check spelling, or add the household under Residents.</p>';
    $$('#results .result').forEach((el) => el.addEventListener('click', () => selectHousehold(households.find((h) => h.id == el.dataset.id), el)));
  }, 200);
});

function householdResult(h) {
  const names = h.residents.map((r) => `${esc(r.first_name)} ${esc(r.last_name)}`).join(', ') || '<span class="muted">No residents yet</span>';
  return `<div class="result" data-id="${h.id}"><b>${esc(h.address)}</b>${h.lot ? ` <span class="muted small">Lot ${esc(h.lot)}</span>` : ''}
    ${h.open_packages ? `<span class="pill warn">${h.open_packages} waiting</span>` : ''}<div class="small">${names}</div></div>`;
}

function reachPills(r) {
  const out = [];
  out.push(r.push_devices > 0 ? `<span class="pill ok">Push ✓</span>` : `<span class="pill">No push</span>`);
  if (r.opted_out_at) out.push('<span class="pill bad">Texted STOP</span>');
  else if (r.sms_opt_in) out.push('<span class="pill ok">Emergency texts ✓</span>');
  else if (r.phone) out.push('<span class="pill warn">Awaiting YES</span>');
  else out.push('<span class="pill">No phone</span>');
  return out.join(' ');
}

function selectHousehold(h, el) {
  selectedHousehold = h;
  $$('#results .result').forEach((x) => x.classList.toggle('selected', x === el));
  $('#logHint').classList.add('hidden'); $('#pkgDone').classList.add('hidden'); $('#pkgForm').classList.remove('hidden');
  const pushCount = h.residents.filter((r) => r.push_devices > 0).length;
  $('#pkgHousehold').innerHTML = `<div class="banner ok"><b>${esc(h.address)}</b><br>
    ${h.residents.map((r) => `${esc(r.first_name)} ${esc(r.last_name)} ${reachPills(r)}`).join('<br>') || 'No residents registered'}
    ${h.residents.length && !pushCount ? '<br><span class="small">Nobody in this household has push turned on, so they will not get a notification. Tell them at pickup, or invite them to sign up.</span>' : ''}</div>`;
  $('#pkgForm button').focus();
}

$('#pkgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!selectedHousehold) return;
  const btn = e.submitter; btn.disabled = true;
  try {
    const r = await api('/api/packages', { body: { household_id: selectedHousehold.id } });
    $('#pkgForm').classList.add('hidden');
    const n = r.notified;
    $('#pkgDone').classList.remove('hidden');
    $('#pkgDone').innerHTML = `<div class="big-ok">✓</div><p style="text-align:center"><b>Package logged for ${esc(selectedHousehold.address)}</b><br>
      Notified ${n.push_devices} phone${n.push_devices === 1 ? '' : 's'} by push${n.sms ? ` and ${n.sms} by text` : ''}.</p>
      <p><button class="btn block" id="nextPkg">Log another package</button></p>`;
    $('#nextPkg').addEventListener('click', () => { $('#search').value = ''; $('#results').innerHTML = ''; $('#pkgDone').classList.add('hidden'); $('#logHint').classList.remove('hidden'); $('#search').focus(); });
    loadOpen(); loadStats();
  } catch (x) { toast(x.message); } finally { btn.disabled = false; }
});

$('#refreshOpen').addEventListener('click', loadOpen);
async function loadOpen() {
  const { packages } = await api('/api/packages?open=1');
  if (!packages.length) { $('#openList').innerHTML = '<p class="muted">No packages waiting.</p>'; return; }
  $('#openList').innerHTML = `<table><thead><tr><th>Arrived</th><th>Household</th><th>Notified</th><th></th></tr></thead><tbody>
    ${packages.map((p) => `<tr><td>${when(p.logged_at)}</td><td>${esc(p.address)}</td>
      <td>${p.notifications ? `<span class="pill ok">${p.notifications} phone${p.notifications > 1 ? 's' : ''}</span>` : '<span class="pill warn">nobody</span>'}${p.failed ? ` <span class="pill bad">${p.failed} failed</span>` : ''}</td>
      <td><button class="btn small" data-pickup="${p.id}">Picked up</button></td></tr>`).join('')}</tbody></table>`;
  $$('[data-pickup]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/packages/${b.dataset.pickup}/pickup`, { body: {} });
    toast('Marked as picked up'); loadOpen(); loadStats();
  }));
}

// ---------- emergency ----------
async function loadEmergencyView() {
  const { groups, streets } = await api('/api/groups');
  $('#streetChips').innerHTML = streets.map((s) => `<span class="chip" data-street="${esc(s.street)}">${esc(s.street)} (${s.households})</span>`).join('') || '<span class="muted small">No streets set on households yet</span>';
  $('#groupChips').innerHTML = groups.map((g) => `<span class="chip" data-group="${g.id}">${esc(g.name)} (${g.households})</span>`).join('') || '<span class="muted small">No groups yet (create them under Residents)</span>';
  $$('#streetChips .chip, #groupChips .chip').forEach((c) => c.addEventListener('click', () => { c.classList.toggle('on'); updateTarget(); }));
  updateSeg(); updatePreview();
}

$('#tpl').addEventListener('change', () => {
  const v = $('#tpl').value; if (!v) return;
  const [t, b] = v.split('|'); $('#eTitle').value = t; $('#eBody').value = b; updateSeg(); updatePreview();
});
$('#targetAll').addEventListener('click', (e) => {
  const c = e.target.closest('.chip'); if (!c) return;
  $$('#targetAll .chip').forEach((x) => x.classList.toggle('on', x === c));
  $('#targetPick').classList.toggle('hidden', c.dataset.all === '1');
  updateTarget();
});
function updateTarget() {
  const all = $('#targetAll .chip.on').dataset.all === '1';
  target = all ? { all: true } : {
    streets: $$('#streetChips .chip.on').map((c) => c.dataset.street),
    groups: $$('#groupChips .chip.on').map((c) => Number(c.dataset.group)),
  };
  updatePreview();
}

// GSM-7 check mirrors the server
const GSM = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const PREFIX = 'Crystal Park HOA ALERT: ';
function segments(text) {
  let len = 0;
  for (const ch of text) { if (GSM.includes(ch)) len++; else if ('^{}\\[~]|€'.includes(ch)) len += 2; else { const n = [...text].length; return { enc: 'UCS-2', len: n, seg: n <= 70 ? 1 : Math.ceil(n / 67), bad: ch }; } }
  return { enc: 'GSM-7', len, seg: len <= 160 ? 1 : Math.ceil(len / 153) };
}
function updateSeg() {
  const s = segments(PREFIX + $('#eBody').value);
  const warn = s.enc === 'UCS-2' ? ` <span class="pill bad">Contains "${esc(s.bad)}" (emoji or special character): each text holds only 70 characters</span>` : '';
  $('#segInfo').innerHTML = `${s.len} characters incl. "${PREFIX.trim()}" prefix · <b>${s.seg} text segment${s.seg > 1 ? 's' : ''} per person</b>${s.seg > 1 ? ' <span class="pill warn">costs ' + s.seg + '× — shorten to stay at 1</span>' : ''}${warn}`;
}
let prevTimer;
$('#eBody').addEventListener('input', () => { updateSeg(); clearTimeout(prevTimer); prevTimer = setTimeout(updatePreview, 400); });

async function updatePreview() {
  try {
    const p = await api('/api/broadcasts/preview', { body: { target, body: $('#eBody').value } });
    $('#previewBox').innerHTML = `<div class="row">
      <div><span class="small muted">Households</span><br><b>${p.households}</b></div>
      <div><span class="small muted">Text messages</span><br><b>${p.sms_numbers}</b> <span class="small muted">unique numbers</span></div>
      <div><span class="small muted">Push notifications</span><br><b>${p.push_devices}</b> <span class="small muted">phones</span></div>
      <div><span class="small muted">Estimated cost</span><br><b>$${p.est_cost.toFixed(2)}</b></div></div>
      ${p.unreachable ? `<p class="small" style="margin-bottom:0"><span class="pill warn">${p.unreachable} residents can't be reached</span> (no text consent and no push). See Residents › Can't be reached, and phone them.</p>` : ''}`;
    return p;
  } catch (x) { $('#previewBox').innerHTML = `<span class="muted">${esc(x.message)}</span>`; return null; }
}

$('#reviewBtn').addEventListener('click', async () => {
  const title = $('#eTitle').value.trim(), body = $('#eBody').value.trim();
  if (!title || !body) return toast('Add a title and a message first');
  const p = await updatePreview(); if (!p) return;
  if (!p.sms_numbers && !p.push_devices) return toast('Nobody would receive this alert');
  const m = modal(`<h2 style="color:var(--danger)">Send emergency alert?</h2>
    <p>This goes out <b>immediately</b> to <b>${p.sms_numbers} phone numbers by text</b> and <b>${p.push_devices} phones by push</b>${target.all ? ' — everyone in Crystal Park' : ''}.</p>
    <div class="preview-sms">${esc(p.sms_text)}</div>
    <p class="small muted">${p.segments.segments} segment(s) per text · estimated cost $${p.est_cost.toFixed(2)}</p>
    <label for="cSend">Type <b>SEND</b> to confirm</label><input id="cSend" autocomplete="off">
    <label for="cPw">Your password</label><input id="cPw" type="password" autocomplete="current-password">
    <p class="banner bad hidden" id="cErr"></p>
    <div class="row" style="margin-top:14px"><button class="btn secondary" id="cCancel">Cancel</button><button class="btn danger" id="cGo" disabled>Send emergency alert</button></div>`, 'emergency');
  const go = $('#cGo', m);
  $('#cSend', m).addEventListener('input', (e) => (go.disabled = e.target.value.trim() !== 'SEND'));
  $('#cCancel', m).addEventListener('click', closeModal);
  $('#cSend', m).focus();
  go.addEventListener('click', async () => {
    go.disabled = true; go.textContent = 'Sending…';
    try {
      const r = await api('/api/broadcasts', { body: { title, body, target, confirm: 'SEND', password: $('#cPw', m).value } });
      closeModal(); $('#eTitle').value = ''; $('#eBody').value = ''; $('#tpl').value = '';
      openTracker(r.broadcast.id);
    } catch (x) { const e = $('#cErr', m); e.textContent = x.message; e.classList.remove('hidden'); go.disabled = false; go.textContent = 'Send emergency alert'; }
  });
});

// ---------- tracker ----------
function openTracker(id) {
  show('tracker'); $$('#nav button').forEach((b) => b.classList.remove('active'));
  const el = $('#view-tracker');
  el.innerHTML = '<div class="card">Loading…</div>';
  const tick = async () => {
    // While anything is queued, ask the server to send the next batch (keeps sending fast on the free plan)
    try { await api('/api/queue/run', { body: {} }); } catch { /* cron will continue */ }
    const d = await api(`/api/broadcasts/${id}`);
    renderTracker(el, d);
    if (!d.remaining && !Object.keys(d.totals.sms).some((k) => k === 'queued' || k === 'sending')) {
      clearInterval(trackerTimer); trackerTimer = setInterval(async () => renderTracker(el, await api(`/api/broadcasts/${id}`)), 10000);
    }
  };
  clearInterval(trackerTimer); tick(); trackerTimer = setInterval(tick, 2500);
}

function renderTracker(el, d) {
  const b = d.broadcast, s = d.totals.sms, p = d.totals.push;
  const total = Object.values(s).reduce((a, n) => a + n, 0);
  const deliv = s.delivered || 0, sent = s.sent || 0, failed = s.failed || 0, pending = (s.queued || 0) + (s.sending || 0);
  const pct = (n) => (total ? (n / total) * 100 : 0);
  const pTotal = Object.values(p).reduce((a, n) => a + n, 0);
  const filter = el.dataset.filter || 'all';
  const rows = d.recipients.filter((r) => filter === 'all' || (filter === 'failed' ? r.status === 'failed' : r.channel === filter));
  el.innerHTML = `<div class="card emergency-card">
    <div class="row" style="align-items:flex-start"><div><h2>${esc(b.title)}</h2><p class="muted small">Sent ${when(b.created_at)} by ${esc(b.created_by_name || '')}</p></div>
    <div style="flex:0 0 auto"><button class="btn secondary small" id="tBack">All alerts</button></div></div>
    <div class="preview-sms">${esc(b.body)}</div>
    <h3 style="margin-top:16px">Text messages: ${deliv} delivered · ${sent} waiting for phone company · ${pending} sending · ${failed} failed (of ${total})</h3>
    <div class="progress"><span style="width:${pct(deliv)}%;background:var(--ok)"></span><span style="width:${pct(sent)}%;background:#79c2a0"></span><span style="width:${pct(pending)}%;background:#c9d0db"></span><span style="width:${pct(failed)}%;background:var(--danger)"></span></div>
    <p class="small">Push notifications: ${p.delivered || 0} opened by phone · ${p.sent || 0} sent · ${(p.queued || 0) + (p.sending || 0)} sending · ${p.failed || 0} failed (of ${pTotal})</p>
    ${failed ? `<div class="banner bad"><b>${failed} text${failed > 1 ? 's' : ''} failed.</b> Temporary errors were already retried automatically.
      <div class="row" style="margin-top:8px"><button class="btn danger small" id="tRetry">Retry failed texts</button><a class="btn secondary small" href="/api/broadcasts/${b.id}/failed.csv">Download call list (CSV)</a></div></div>` : ''}
  </div>
  <div class="card"><div class="chips" id="tFilter">${['all', 'failed', 'sms', 'push'].map((f) => `<span class="chip ${f === filter ? 'on' : ''}" data-f="${f}">${{ all: 'All', failed: 'Failed', sms: 'Texts', push: 'Push' }[f]}</span>`).join('')}</div>
  <table style="margin-top:10px"><thead><tr><th>Resident</th><th>Address</th><th>Channel</th><th>To</th><th>Status</th><th>Detail</th></tr></thead><tbody>
  ${rows.slice(0, 1000).map((r) => `<tr><td>${esc(r.first_name)} ${esc(r.last_name)}</td><td>${esc(r.address)}</td><td>${r.channel === 'sms' ? 'Text' : 'Push'}</td><td>${esc(r.channel === 'sms' ? fmtPhone(r.to_addr) : r.to_addr)}</td>
    <td>${statusPill(r.status)}</td><td class="small muted">${esc(r.error || '')}${r.attempts > 1 ? ` (${r.attempts} tries)` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
  $('#tBack', el).addEventListener('click', () => show('history'));
  $('#tRetry', el)?.addEventListener('click', async () => { const r = await api(`/api/broadcasts/${b.id}/retry`, { body: {} }); toast(`${r.requeued} texts queued again`); openTracker(b.id); });
  $$('#tFilter .chip', el).forEach((c) => c.addEventListener('click', () => { el.dataset.filter = c.dataset.f; renderTracker(el, d); }));
}
const statusPill = (s) => `<span class="pill ${{ delivered: 'ok', sent: 'info', failed: 'bad', queued: 'warn', sending: 'warn' }[s] || ''}">${s}</span>`;

// ---------- history ----------
async function loadHistory() {
  const { broadcasts } = await api('/api/broadcasts');
  $('#historyList').innerHTML = broadcasts.length ? `<table><thead><tr><th>Sent</th><th>Title</th><th>By</th><th>Texts</th><th>Push</th><th>Failed</th></tr></thead><tbody>
    ${broadcasts.map((b) => `<tr style="cursor:pointer" data-b="${b.id}"><td>${when(b.created_at)}</td><td><b>${esc(b.title)}</b></td><td>${esc(b.created_by_name || '')}</td>
      <td>${b.sms_delivered}/${b.sms_count} delivered</td><td>${b.push_count}</td><td>${b.failed ? `<span class="pill bad">${b.failed}</span>` : '0'}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No emergency alerts have been sent.</p>';
  $$('[data-b]').forEach((tr) => tr.addEventListener('click', () => openTracker(tr.dataset.b)));
}

// ---------- residents ----------
async function loadResidentsView() { loadUnreachable(); loadGroups(); }

let rTimer;
$('#rsearch').addEventListener('input', () => {
  clearTimeout(rTimer);
  rTimer = setTimeout(async () => {
    const q = $('#rsearch').value.trim();
    if (q.length < 2) { $('#rresults').innerHTML = ''; return; }
    const { households } = await api(`/api/search?q=${encodeURIComponent(q)}`);
    $('#rresults').innerHTML = households.map(householdResult).join('') || '<p class="muted">No match</p>';
    $$('#rresults .result').forEach((el) => el.addEventListener('click', () => openHousehold(el.dataset.id)));
  }, 200);
});

async function openHousehold(id) {
  const { household: h, packages } = await api(`/api/households/${id}`);
  const card = $('#hhCard');
  card.innerHTML = `<h2>${esc(h.address)}</h2>
    <p class="small muted">${h.street ? esc(h.street) + ' · ' : ''}${h.lot ? 'Lot ' + esc(h.lot) + ' · ' : ''}Sign-up code: <b style="font-size:1.1rem;letter-spacing:.08em">${esc(h.join_code)}</b>
    ${ME.role === 'admin' ? ' <button class="btn secondary small" id="newCode">New code</button>' : ''}</p>
    <table><tbody>${h.residents.map((r) => `<tr><td><b>${esc(r.first_name)} ${esc(r.last_name)}</b><div class="small muted">${esc(fmtPhone(r.phone))} ${esc(r.email || '')}</div><div>${reachPills(r)}</div></td>
      <td style="text-align:right">
        ${r.phone && !r.sms_opt_in && !r.opted_out_at ? `<button class="btn secondary small" data-consent="${r.id}">Paper consent on file</button> <button class="btn secondary small" data-optin="${r.id}">Resend YES text</button>` : ''}
        <button class="btn secondary small" data-link="${r.id}">Personal link</button>
        <button class="btn secondary small" data-edit="${r.id}">Edit</button></td></tr>`).join('') || '<tr><td class="muted">No residents yet</td></tr>'}</tbody></table>
    <h3 style="margin-top:14px">Add resident</h3>
    <form id="addRes" class="row">
      <div><label>First name</label><input name="first_name" required></div><div><label>Last name</label><input name="last_name" required></div>
      <div><label>Mobile phone</label><input name="phone" type="tel"></div><div><label>Email</label><input name="email" type="email"></div>
      <div style="flex:0 0 100%"><label class="check"><input type="checkbox" name="paper_consent"> Resident signed a paper consent form for emergency texts (no YES text needed)</label>
      <button class="btn" type="submit">Add resident</button></div>
    </form>
    ${packages.length ? `<h3 style="margin-top:14px">Recent packages</h3><table><tbody>${packages.map((p) => `<tr><td>${when(p.logged_at)}</td><td>${p.picked_up_at ? `<span class="pill ok">picked up ${when(p.picked_up_at)}</span>` : '<span class="pill warn">waiting</span>'}</td></tr>`).join('')}</tbody></table>` : ''}`;

  $('#newCode', card)?.addEventListener('click', async () => { await api(`/api/households/${id}/new-code`, { body: {} }); openHousehold(id); });
  $('#addRes', card).addEventListener('submit', async (e) => {
    e.preventDefault(); const f = new FormData(e.target);
    try {
      await api('/api/residents', { body: { household_id: h.id, first_name: f.get('first_name'), last_name: f.get('last_name'), phone: f.get('phone'), email: f.get('email'), paper_consent: !!f.get('paper_consent') } });
      toast('Resident added'); openHousehold(id);
    } catch (x) { toast(x.message); }
  });
  $$('[data-consent]', card).forEach((b) => b.addEventListener('click', async () => { if (!confirm('Confirm a signed paper consent form is on file?')) return; await api(`/api/residents/${b.dataset.consent}/consent`, { body: {} }); openHousehold(id); }));
  $$('[data-optin]', card).forEach((b) => b.addEventListener('click', async () => { await api(`/api/residents/${b.dataset.optin}/resend-optin`, { body: {} }); toast('YES request text queued'); }));
  $$('[data-link]', card).forEach((b) => b.addEventListener('click', async () => {
    const { url } = await api(`/api/residents/${b.dataset.link}/link`);
    modal(`<h2>Personal link</h2><p class="small">Send this to the resident (or open it on their phone at the office). It lets them turn on notifications and see their packages. Keep it private.</p>
      <input value="${esc(url)}" readonly onclick="this.select()"><div class="row" style="margin-top:12px"><button class="btn" id="copyL">Copy</button><button class="btn secondary" id="closeL">Close</button></div>`);
    $('#copyL').addEventListener('click', () => { navigator.clipboard.writeText(url); toast('Copied'); });
    $('#closeL').addEventListener('click', closeModal);
  }));
  $$('[data-edit]', card).forEach((b) => b.addEventListener('click', () => {
    const r = h.residents.find((x) => x.id == b.dataset.edit);
    const m = modal(`<h2>Edit resident</h2>
      <label>First name</label><input id="eF" value="${esc(r.first_name)}"><label>Last name</label><input id="eL" value="${esc(r.last_name)}">
      <label>Mobile phone</label><input id="eP" value="${esc(r.phone || '')}"><label>Email</label><input id="eE" value="${esc(r.email || '')}">
      <p class="small muted">Changing the phone number sends a new YES request text.</p>
      <div class="row" style="margin-top:12px"><button class="btn danger" id="eDel">Remove resident</button><button class="btn secondary" id="eC">Cancel</button><button class="btn" id="eS">Save</button></div>`);
    $('#eC', m).addEventListener('click', closeModal);
    $('#eS', m).addEventListener('click', async () => {
      try { await api(`/api/residents/${r.id}`, { method: 'PUT', body: { first_name: $('#eF', m).value, last_name: $('#eL', m).value, phone: $('#eP', m).value, email: $('#eE', m).value } }); closeModal(); openHousehold(id); }
      catch (x) { toast(x.message); }
    });
    $('#eDel', m).addEventListener('click', async () => { if (!confirm('Remove this resident? They will stop getting notifications.')) return; await api(`/api/residents/${r.id}`, { method: 'PUT', body: { active: false } }); closeModal(); openHousehold(id); });
  }));
}

async function loadUnreachable() {
  const { residents } = await api('/api/unreachable');
  $('#unreachCard').innerHTML = `<h2>Can't be reached in an emergency (${residents.length})</h2>
    <p class="small muted">These residents have neither confirmed emergency texts nor push notifications. Follow up with them, or phone them during an emergency.</p>
    ${residents.length ? `<table><thead><tr><th>Name</th><th>Address</th><th>Phone</th><th>Reason</th></tr></thead><tbody>${residents.slice(0, 200).map((r) => `<tr><td>${esc(r.first_name)} ${esc(r.last_name)}</td><td>${esc(r.address)}</td><td>${esc(fmtPhone(r.phone))}</td>
      <td class="small">${r.opted_out_at ? 'Texted STOP' : r.phone ? "Hasn't replied YES" : 'No mobile number'}</td></tr>`).join('')}</tbody></table>${residents.length > 200 ? '<p class="small muted">Showing first 200.</p>' : ''}` : '<p class="pill ok">Everyone can be reached</p>'}`;
}

$('#hhForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { const r = await api('/api/households', { body: { address: $('#hAddr').value, street: $('#hStreet').value, lot: $('#hLot').value } }); toast(`Added. Sign-up code ${r.household.join_code}`); e.target.reset(); }
  catch (x) { toast(x.message); }
});
$('#importBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/import', { body: { csv: $('#csv').value, send_optin: $('#csvOptin').checked } });
    $('#importOut').innerHTML = `<div class="banner ok">Added ${r.households} households and ${r.residents} residents.</div>${r.errors.length ? `<div class="banner bad">${r.errors.map(esc).join('<br>')}</div>` : ''}`;
  } catch (x) { toast(x.message); }
});

async function loadGroups() {
  const { groups } = await api('/api/groups');
  $('#groupList').innerHTML = groups.length ? `<table><tbody>${groups.map((g) => `<tr><td><b>${esc(g.name)}</b></td><td>${g.households} households</td>
    <td style="text-align:right"><button class="btn secondary small" data-gedit="${g.id}" data-gname="${esc(g.name)}">Members</button> <button class="btn secondary small" data-gdel="${g.id}">Delete</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No custom groups yet.</p>';
  $$('[data-gdel]').forEach((b) => b.addEventListener('click', async () => { if (confirm('Delete group?')) { await api(`/api/groups/${b.dataset.gdel}`, { method: 'DELETE' }); loadGroups(); } }));
  $$('[data-gedit]').forEach((b) => b.addEventListener('click', () => editGroup(b.dataset.gedit, b.dataset.gname)));
}
$('#gAdd').addEventListener('click', async () => {
  if (!$('#gName').value.trim()) return;
  try { await api('/api/groups', { body: { name: $('#gName').value } }); $('#gName').value = ''; loadGroups(); } catch (x) { toast(x.message); }
});

async function editGroup(id, name) {
  const [{ households: members }, { households: all }] = await Promise.all([api(`/api/groups/${id}`), api('/api/households')]);
  const inGroup = new Set(members.map((h) => h.id));
  const m = modal(`<h2>${esc(name)}</h2><input id="gFilter" placeholder="Filter by address or street">
    <div id="gBoxes" style="max-height:50vh;overflow:auto;margin-top:8px">${all.map((h) => `<label class="check" data-txt="${esc((h.address + ' ' + (h.street || '')).toLowerCase())}"><input type="checkbox" value="${h.id}" ${inGroup.has(h.id) ? 'checked' : ''}> ${esc(h.address)} <span class="muted small">${esc(h.street || '')}</span></label>`).join('')}</div>
    <div class="row" style="margin-top:12px"><button class="btn secondary" id="gC">Cancel</button><button class="btn" id="gS">Save</button></div>`);
  $('#gFilter', m).addEventListener('input', (e) => { const q = e.target.value.toLowerCase(); $$('#gBoxes label', m).forEach((l) => l.classList.toggle('hidden', !l.dataset.txt.includes(q))); });
  $('#gC', m).addEventListener('click', closeModal);
  $('#gS', m).addEventListener('click', async () => {
    const checked = new Set($$('#gBoxes input:checked', m).map((i) => Number(i.value)));
    await api(`/api/groups/${id}`, { method: 'PUT', body: { add: [...checked].filter((x) => !inGroup.has(x)), remove: [...inGroup].filter((x) => !checked.has(x)) } });
    closeModal(); loadGroups();
  });
}

// ---------- settings ----------
async function loadSettings() {
  const s = await api('/api/stats');
  $('#sysStatus').innerHTML = `<table><tbody>
    <tr><td>Text messages (Telnyx)</td><td>${s.sms_live ? '<span class="pill ok">Connected</span>' : '<span class="pill warn">Demo mode: not connected</span>'}</td></tr>
    <tr><td>Push notifications</td><td>${s.push_live ? '<span class="pill ok">On</span>' : '<span class="pill warn">VAPID keys missing</span>'}</td></tr>
    <tr><td>Messages waiting in queue</td><td>${s.remaining} (${s.remaining_emergency} emergency)</td></tr>
    <tr><td>Texts sent this month</td><td>${s.sms_this_month} (about $${(s.sms_this_month * 0.0097).toFixed(2)})</td></tr>
    <tr><td>Push notifications this month</td><td>${s.push_this_month} (free)</td></tr></tbody></table>
    <p><button class="btn secondary small" id="runQ">Process queue now</button></p>`;
  $('#runQ').addEventListener('click', async () => { const r = await api('/api/queue/run', { body: {} }); toast(`Processed ${r.processed}, ${r.remaining} left`); });
  if (ME.role !== 'admin') return;
  const { staff } = await api('/api/staff');
  $('#staffList').innerHTML = `<table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead><tbody>${staff.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td>
    <td><select data-role="${u.id}">${['clerk', 'emergency', 'admin'].map((r) => `<option ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
    <td>${u.id === ME.id ? '<span class="muted small">you</span>' : `<button class="btn secondary small" data-active="${u.id}" data-on="${u.active}">${u.active ? 'Disable' : 'Enable'}</button>`}</td></tr>`).join('')}</tbody></table>`;
  $$('[data-role]').forEach((s) => s.addEventListener('change', async () => { await api(`/api/staff/${s.dataset.role}`, { method: 'PUT', body: { role: s.value } }); toast('Role updated'); }));
  $$('[data-active]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/staff/${b.dataset.active}`, { method: 'PUT', body: { active: b.dataset.on !== '1' } }); loadSettings(); }));
  const { entries } = await api('/api/audit');
  $('#auditList').innerHTML = `<table><tbody>${entries.slice(0, 60).map((a) => `<tr><td class="small">${when(a.at)}</td><td>${esc(a.name || 'system/resident')}</td><td>${esc(a.action)}</td><td class="small muted">${esc((a.detail || '').slice(0, 120))}</td></tr>`).join('')}</tbody></table>`;
}
$('#staffForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/staff', { body: { name: $('#stName').value, email: $('#stEmail').value, password: $('#stPw').value, role: $('#stRole').value } }); e.target.reset(); toast('Staff member added'); loadSettings(); }
  catch (x) { toast(x.message); }
});

boot();
