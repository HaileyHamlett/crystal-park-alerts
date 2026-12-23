// Connects your approved Telnyx number so real texts are sent.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const isWin = process.platform === 'win32';
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

console.log('\nConnect Telnyx (real text messages)\n');
console.log('Find these in your Telnyx account (portal.telnyx.com):');
const key = (await rl.question('1. API key (Auth > API Keys, starts with KEY...): ')).trim();
let from = (await rl.question('2. Your toll-free number (e.g. 888-555-1234): ')).trim();
const pub = (await rl.question('3. Public key (Keys & Credentials > Public Key): ')).trim();
rl.close();
const d = from.replace(/\D/g, '');
from = d.length === 10 ? '+1' + d : d.length === 11 ? '+' + d : from;
if (!key || !/^\+1\d{10}$/.test(from)) { console.error('\nThe API key or number looks wrong. Please run again.'); process.exit(1); }

const tmp = '.secrets-upload.json'; // relative: avoids problems with spaces in folder names
const vals = { TELNYX_API_KEY: key, TELNYX_FROM: from };
if (pub) vals.TELNYX_PUBLIC_KEY = pub;
fs.writeFileSync(tmp, JSON.stringify(vals));
const p = spawn(isWin ? 'npx.cmd' : 'npx', ['wrangler', 'secret', 'bulk', tmp], { shell: isWin, stdio: 'inherit' });
p.on('close', (code) => {
  fs.rmSync(tmp, { force: true });
  let url = '';
  try { url = JSON.parse(fs.readFileSync(path.join(root, '.setup-secrets.json'), 'utf8')).PUBLIC_URL; } catch {}
  if (code !== 0) { console.error('\nSomething went wrong. Run setup.bat first, then try again.'); process.exit(1); }
  console.log(`\nDONE. Real texts are now on.\n\nLast step in Telnyx: open Messaging > your Messaging Profile and set\n"Inbound webhook URL" to:\n\n   ${url || 'https://<your-website>'}/api/webhooks/telnyx\n\nThis lets residents reply YES and STOP.\n`);
});
