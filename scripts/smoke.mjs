#!/usr/bin/env node
// [fork] Starts the real server.mjs on a throwaway home, config and free port, checks the main
// routes, and cleans up. Never touches the owner's room: no config.json, .env, data/ or port 8321.
// Every CLI path points at a file that does not exist and API keys are dropped, so all four
// members stay offline and no model can be called.
//   node scripts/smoke.mjs          check and stop
//   node scripts/smoke.mjs --keep   check, then leave it up for a browser until Ctrl+C

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatroom-smoke-'));
const port = await new Promise((resolve, reject) => {
  const s = net.createServer().on('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const missing = path.join(home, 'no-such-cli');
const cfgFile = path.join(home, 'config.json');
fs.writeFileSync(cfgFile, JSON.stringify({
  port, language: 'ko', webSearch: false, imageGen: false, external: { enabled: false },
  bins: { claude: missing, codex: missing, grok: missing, agy: missing },
}));
const env = { ...process.env, CHATROOM_HOME: home, CHATROOM_CONFIG: cfgFile };
for (const k of Object.keys(env)) if (/API_KEY|_TOKEN$|^PORT$|^NODE_OPTIONS$/.test(k)) delete env[k];

let log = '';
const child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const exited = new Promise((r) => { child.on('exit', r); child.on('error', r); });
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

const request = (method, url, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, timeout: 5000 }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (d) => { text += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      .on('error', reject).on('close', () => reject(new Error('response cut off'))); // no effect after 'end'
  });
  req.on('timeout', () => req.destroy(new Error('timeout'))).on('error', reject);
  req.end(body);
});
const json = { 'content-type': 'application/json' };

let failed = 0;
async function check(name, fn) {
  try {
    const bad = await fn();
    if (bad) throw new Error(bad);
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}: ${e.message}`);
  }
}

async function main() {
  let up = false;
  for (let i = 0; i < 100 && !up && child.exitCode === null; i++) {
    up = await request('GET', '/api/state').then((r) => r.status === 200, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  if (!up) { failed++; console.log('FAIL  server did not start'); return; }

  await check('all members offline, room off', async () => {
    const s = JSON.parse((await request('GET', '/api/state')).text);
    if (s.members.length !== 4 || s.members.some((m) => m.available)) return 'a member is available';
    if (s.room.running) return 'the room is running';
  });
  if (failed) return; // the checks below post messages, which only an offline room may receive
  for (const p of ['/', '/world.html', '/app.js', '/i18n.js', '/style.css', '/api/world', '/api/history']) {
    await check(`GET ${p}`, async () => { const r = await request('GET', p); if (r.status !== 200 || !r.text) return `status ${r.status}`; });
  }
  await check('a message is stored', async () => {
    const r = await request('POST', '/api/send', { headers: json, body: JSON.stringify({ text: 'smoke test' }) });
    if (r.status !== 200) return `status ${r.status}`;
    const s = JSON.parse((await request('GET', '/api/state')).text);
    if (!s.messages.some((m) => m.from === 'user' && m.text === 'smoke test')) return 'message missing';
  });
  await check('foreign Host refused (421)', async () => { const r = await request('GET', '/api/state', { headers: { host: 'evil.example' } }); if (r.status !== 421) return `status ${r.status}`; });
  await check('foreign Origin refused (403)', async () => {
    const r = await request('POST', '/api/send', { headers: { ...json, origin: 'http://evil.example' }, body: '{"text":"x"}' });
    if (r.status !== 403) return `status ${r.status}`;
  });
  await check('dev bridge needs its token', async () => { const r = await request('GET', '/api/dev/status'); if (r.status !== 401 && r.status !== 403) return `status ${r.status}`; });
  await check('workspace pages are sandboxed', async () => {
    fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
    fs.writeFileSync(path.join(home, 'workspace', 'smoke.html'), '<p>smoke</p>');
    const r = await request('GET', '/ws/smoke.html');
    const csp = r.headers['content-security-policy'] || '';
    if (r.status !== 200) return `status ${r.status}`;
    if (!csp.includes("default-src 'none'") || !csp.includes('sandbox allow-scripts') || csp.includes('allow-same-origin')) return `CSP: ${csp}`;
  });
  await check('.env is not served', async () => { const r = await request('GET', '/ws/..%2f.env'); if (r.status === 200) return 'served'; });
}

const stop = () => { if (child.exitCode === null) child.kill(); };
process.on('SIGINT', stop).on('SIGTERM', stop);
try {
  await main();
  if (failed) console.log(`\n--- server output ---\n${log}`);
  else if (keep) { console.log(`\nOpen http://localhost:${port} (members offline). Ctrl+C stops it and removes ${home}`); await exited; }
} finally {
  stop();
  await exited;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `\n${failed} check(s) failed` : '\nsmoke test passed');
process.exitCode = failed ? 1 : 0;
