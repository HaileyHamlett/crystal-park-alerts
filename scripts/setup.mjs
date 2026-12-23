// One-click setup: puts Crystal Park online on your free Cloudflare account.
// Run by double-clicking setup.bat (Windows) or `node scripts/setup.mjs`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const isWin = process.platform === 'win32';
const say = (m) => console.log(`\n=== ${m} ===`);
const fail = (m) => { console.error(`\nSETUP STOPPED: ${m}\n`); process.exit(1); };

// Run a command, showing its output live; also return what it printed.
function run(cmd, args, { allowFail = false, quiet = false, interactive = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { shell: isWin, stdio: interactive ? 'inherit' : ['inherit', 'pipe', 'pipe'] });
    let out = '';
    p.stdout?.on('data', (d) => { out += d; if (!quiet) process.stdout.write(d); });
    p.stderr?.on('data', (d) => { out += d; if (!quiet) process.stderr.write(d); });
    p.on('close', (code) => {
      if (code !== 0 && !allowFail) fail(`"${cmd} ${args.join(' ')}" did not work (see the message above).`);
      resolve({ code, out });
    });
  });
}
const wr = (args, opts) => run(isWin ? 'npx.cmd' : 'npx', ['wrangler', ...args], opts);

const major = Number(process.versions.node.split('.')[0]);
if (major < 20) fail(`Node.js 20 or newer is needed (you have ${process.versions.node}). Install the LTS version from https://nodejs.org and try again.`);

// Saved values, so running setup again doesn't change your keys
const infoFile = path.join(root, '.setup-secrets.json');
const saved = fs.existsSync(infoFile) ? JSON.parse(fs.readFileSync(infoFile, 'utf8')) : {};
const save = () => fs.writeFileSync(infoFile, JSON.stringify(saved, null, 2));

say('Step 1 of 6: Installing (about 1 minute)');
if (!fs.existsSync(path.join(root, 'node_modules', 'wrangler'))) {
  await run(isWin ? 'npm.cmd' : 'npm', ['install', '--no-fund', '--no-audit']);
} else console.log('Already installed.');

say('Step 2 of 6: Signing in to Cloudflare');
let who = await wr(['whoami'], { allowFail: true, quiet: true });
if (/not authenticated|You are not logged in/i.test(who.out) || who.code !== 0) {
  console.log('A browser window will open. Sign in (or create a FREE account), then click "Allow".');
  await wr(['login'], { interactive: true });
  who = await wr(['whoami'], { allowFail: true, quiet: true });
}
console.log('Signed in.');

say('Step 3 of 6: Creating the database');
let dbId = null;
const list = await wr(['d1', 'list', '--json'], { allowFail: true, quiet: true });
try {
  const arr = JSON.parse(list.out.slice(list.out.indexOf('[')));
  dbId = arr.find((d) => d.name === 'crystal-park')?.uuid || null;
} catch { /* no list yet */ }
if (dbId) console.log('Database already exists.');
else {
  const c = await wr(['d1', 'create', 'crystal-park'], { quiet: true });
  dbId = (c.out.match(/database_id["\s=:]+["']?([0-9a-f-]{36})/i) || [])[1];
  if (!dbId) { console.log(c.out); fail('Could not read the new database id.'); }
  console.log('Database created.');
}
const tomlPath = path.join(root, 'wrangler.toml');
const toml = fs.readFileSync(tomlPath, 'utf8').replace(/database_id = ".*"/, `database_id = "${dbId}"`);
fs.writeFileSync(tomlPath, toml);
await wr(['d1', 'execute', 'crystal-park', '--remote', '--file=schema.sql', '--yes'], { quiet: true });
console.log('Database tables ready.');

say('Step 4 of 6: Making notification keys');
if (!saved.VAPID_PUBLIC_KEY) {
  const { subtle } = globalThis.crypto;
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', kp.privateKey);
  saved.VAPID_PUBLIC_KEY = Buffer.from(new Uint8Array(await subtle.exportKey('raw', kp.publicKey))).toString('base64url');
  saved.VAPID_PRIVATE_JWK = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });
}
if (!saved.SETUP_KEY) {
  const words = ['aspen', 'birch', 'cedar', 'maple', 'pine', 'willow', 'river', 'stone', 'meadow', 'canyon', 'summit', 'valley'];
  const r = crypto.getRandomValues(new Uint32Array(4));
  saved.SETUP_KEY = [...r].map((n, i) => (i < 3 ? words[n % words.length] : String(n % 10000).padStart(4, '0'))).join('-');
}
save();
console.log('Done.');

say('Step 5 of 6: Putting the website online');
console.log('If Cloudflare asks you to choose a "workers.dev subdomain", type a short name like crystalpark-hoa and press Enter.');
await wr(['deploy'], { interactive: true });
// Deploy again quietly (nothing changes) just to read the website address
const dep = await wr(['deploy'], { quiet: true });
const url = (dep.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i) || [])[0];
if (!url) fail('The website was uploaded but I could not find its address. Run setup.bat again.');
saved.PUBLIC_URL = url;
save();

say('Step 6 of 6: Saving settings');
const tmp = '.secrets-upload.json'; // relative: avoids problems with spaces in folder names
const secrets = { PUBLIC_URL: url, SETUP_KEY: saved.SETUP_KEY, VAPID_PUBLIC_KEY: saved.VAPID_PUBLIC_KEY, VAPID_PRIVATE_JWK: saved.VAPID_PRIVATE_JWK };
fs.writeFileSync(tmp, JSON.stringify(secrets));
try { await wr(['secret', 'bulk', tmp], { quiet: true }); } finally { fs.rmSync(tmp, { force: true }); }
console.log('Settings saved.');

const info = `CRYSTAL PARK ALERTS - YOUR WEBSITE

Office screen (staff):   ${url}/staff
Resident sign-up page:   ${url}/join

FIRST LOGIN
1. Open ${url}/staff
2. Fill in your name, email and a password (10+ characters).
3. In "Setup key" type:   ${saved.SETUP_KEY}

Texts are in DEMO MODE until you connect Telnyx:
double-click connect-telnyx.bat when your number is approved.

Keep this file private.
`;
fs.writeFileSync(path.join(root, 'YOUR-WEBSITE-INFO.txt'), info);
console.log('\n' + '*'.repeat(60) + '\n\n  ALL DONE! Your website is online.\n\n' + info.split('\n').map((l) => '  ' + l).join('\n') + '\n  (This is also saved in YOUR-WEBSITE-INFO.txt)\n\n' + '*'.repeat(60));
if (isWin) spawnSync('cmd', ['/c', 'start', '', `${url}/staff`]);
