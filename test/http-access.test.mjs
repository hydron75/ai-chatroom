// [fork] The room's real HTTP code (local and external listener) on loopback with a throwaway home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process'; // [fork]
import { once } from 'node:events'; // [fork]
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline'; // [fork]
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DevBridge } from '../lib/dev.mjs';
import { ExternalGate, setPassword } from '../lib/external.mjs'; // [fork]
import * as i18n from '../lib/i18n.mjs';
import { isLocalHost } from '../lib/local-host.mjs';
import { officeText } from '../lib/office.mjs';
import { pdfPages, PDF_MAX_BYTES, PDF_MAX_PAGES } from '../lib/pdf.mjs';
import { weakEtag, shouldGzip, sendValidated } from '../lib/static-cache.mjs';
import { Store } from '../lib/store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const server = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
const httpCode = server.slice(server.indexOf('const MIME ='), server.indexOf('// First run: say hello once.'));

function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data'));
  return dir;
}

async function serve(t) {
  const home = tempHome(t);
  const store = new Store(home);
  const listeners = [];
  const devBridge = new DevBridge(home, { store, cfg: {}, post() {}, fileChanged() {}, roomView: () => ({}), onPresence() {} });
  t.after(() => devBridge.close());
  const ctx = {
    cfg: { host: '127.0.0.1', port: 8321, external: { enabled: true, https: false, port: 0, host: '127.0.0.1' } },
    http: { createServer: (fn) => { listeners.push(fn); return { on() {}, listen() {} }; } },
    fs, path, URL, Buffer, ROOT, HOME_DIR: home, store, devBridge, ExternalGate, isLocalHost, weakEtag, shouldGzip, sendValidated,
    pdfPages, PDF_MAX_BYTES, PDF_MAX_PAGES, officeText, getLang: i18n.getLang, room: {}, world: { view: () => ({ ok: 1 }) },
    tx: () => new Proxy({}, { get: () => () => '' }), console: { log() {}, error() {} },
  };
  const { saveDoc } = runInNewContext(`${httpCode}\n({ saveDoc })`, ctx);
  assert.equal(listeners.length, 2);
  const ports = [];
  for (const fn of listeners) {
    const s = http.createServer(fn);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    t.after(() => { s.closeAllConnections(); s.close(); });
    ports.push(s.address().port);
  }
  const ask = (port) => (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false, timeout: 3000 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('timeout', () => req.destroy(new Error(`${p} never answered`)));
    req.on('error', reject);
    req.end(body);
  });
  return { home, store, saveDoc, token: devBridge.token, port: ports[0], local: ask(ports[0]), outside: ask(ports[1]) };
}

test('the room page loads its scripts as JavaScript on localhost and 127.0.0.1', async (t) => {
  const { local, port } = await serve(t);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    assert.equal((await local('/', { headers: { host } })).status, 200, host);
    for (const file of ['/app.js', '/i18n.js']) {
      const r = await local(file, { headers: { host } });
      assert.deepEqual([r.status, r.headers['content-type']], [200, 'text/javascript; charset=utf-8'], file);
    }
  }
  assert.equal((await local('/', { headers: { host: 'evil.example' } })).status, 421);
});

test('a POST is taken from the room page itself and from nowhere else', async (t) => {
  const { local, port } = await serve(t);
  const send = async (origin, type = 'application/json') =>
    (await local('/api/react', { method: 'POST', body: '{}', headers: { host: `localhost:${port}`, 'content-type': type, ...(origin && { origin }) } })).status;
  assert.equal(await send(`http://localhost:${port}`), 200);
  assert.equal(await send(`https://localhost:${port}`), 200);
  assert.equal(await send(), 200);
  for (const origin of ['null', 'https://evil.example', `http://localhost:${port + 1}`]) assert.equal(await send(origin), 403, origin);
  assert.equal(await send(`http://localhost:${port}`, 'text/plain'), 403);
});

test('workspace pages may run their own script, stay sandboxed, and keep that when gzipped', async (t) => {
  const { local, store } = await serve(t);
  fs.writeFileSync(store.abs('game.html'), `<script>1</script>${'x'.repeat(4000)}`);
  for (const encoding of ['gzip', 'identity']) {
    const { status, headers } = await local('/ws/game.html', { headers: { 'accept-encoding': encoding } });
    assert.deepEqual([status, headers['content-encoding'] ?? 'identity'], [200, encoding]);
    const csp = Object.fromEntries(headers['content-security-policy'].split(';').map((d) => d.trim().split(/ (.*)/)));
    assert.deepEqual([csp['default-src'], csp['script-src'], csp.sandbox], ["'none'", "'unsafe-inline'", 'allow-scripts']);
    assert.equal(headers['x-content-type-options'], 'nosniff');
  }
});

test('the dev bridge answers its token only, never a browser page or the external listener', async (t) => {
  const { local, outside, token } = await serve(t);
  const status = async (ask, headers) => (await ask('/api/dev/status', { headers })).status;
  const authorization = `Bearer ${token}`;
  assert.equal(await status(local, { authorization }), 200);
  for (const headers of [{}, { authorization: `Bearer ${'0'.repeat(token.length)}` }, { authorization, origin: 'http://localhost:8321' }]) {
    assert.ok([401, 403].includes(await status(local, headers)), JSON.stringify(Object.keys(headers)));
  }
  assert.equal(await status(outside, { authorization }), 404);
});

test('external listener: nothing without a login, the room after it', async (t) => {
  const { outside, home } = await serve(t);
  assert.equal((await outside('/api/world')).status, 401);
  const password = fs.readFileSync(path.join(home, 'data', 'external-password.txt'), 'utf8').trim();
  const login = await outside('/login', { method: 'POST', body: `password=${encodeURIComponent(password)}` });
  assert.equal(login.status, 303);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.equal((await outside('/api/world', { headers: { cookie } })).status, 200);
});

async function login(gate, home, password = fs.readFileSync(path.join(home, 'data', 'external-password.txt'), 'utf8').trim()) { // [fork]
  const body = new URLSearchParams({ password }).toString(); // [fork] browser form encoding
  const req = { method: 'POST', headers: { host: 'room' }, socket: { remoteAddress: '192.0.2.1' }, destroy() {},
    on(event, fn) { if (event === 'data') fn(Buffer.from(body)); if (event === 'end') fn(); } };
  const res = { writeHead(status, headers) { Object.assign(this, { status, headers }); }, end() {} };
  await gate.handle(req, res, '/login', { secure: true });
  return { status: res.status, cookie: res.headers['Set-Cookie']?.split(';')[0] };
}

// [fork] Change the file before the first request, including during startup.
test('external auth picks up a change before the first request and ends old sessions', async (t) => {
  const home = tempHome(t);
  const first = new ExternalGate(home);
  const { cookie } = await login(first, home);
  const restarted = new ExternalGate(home);
  setPassword(home, 'changed');
  fs.utimesSync(first.authFile, 100, 100);
  assert.equal(restarted.valid({ headers: { cookie } }), false);
  assert.equal(restarted.checkPassword('changed'), true);
  assert.equal(first.valid({ headers: { cookie } }), false);
});

test('external auth remembers the mtime from before the startup read', (t) => {
  const home = tempHome(t);
  setPassword(home, 'before');
  const file = path.join(home, 'data', 'external-auth.json');
  const read = fs.readFileSync;
  const hook = t.mock.method(fs, 'readFileSync', (f, ...args) => {
    const data = read(f, ...args);
    if (f === file) {
      hook.mock.restore();
      setPassword(home, 'after');
      fs.utimesSync(file, 100, 100);
    }
    return data;
  });
  const gate = new ExternalGate(home);
  assert.equal(gate.checkPassword('before'), false);
  assert.equal(gate.checkPassword('after'), true);
});

test('external auth retries unreadable and partial changes at the same mtime', async (t) => {
  const home = tempHome(t);
  const gate = new ExternalGate(home);
  const { cookie } = await login(gate, home);
  setPassword(home, 'ready');
  const saved = fs.readFileSync(gate.authFile);
  fs.utimesSync(gate.authFile, 100, 100);
  const busy = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  assert.equal(gate.valid({ headers: { cookie } }), true);
  busy.mock.restore();
  fs.writeFileSync(gate.authFile, '{');
  fs.utimesSync(gate.authFile, 100, 100);
  assert.equal(gate.valid({ headers: { cookie } }), true);
  fs.writeFileSync(gate.authFile, saved);
  fs.utimesSync(gate.authFile, 100, 100);
  assert.equal(gate.valid({ headers: { cookie } }), false);
  assert.equal(gate.checkPassword('ready'), true);
});

test('setPassword publishes a complete file by rename after revoking sessions', async (t) => {
  const home = tempHome(t);
  const gate = new ExternalGate(home);
  const { cookie } = await login(gate, home);
  const rename = fs.renameSync;
  let restarted;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === gate.authFile) restarted = new ExternalGate(home);
  });
  setPassword(home, 'new');
  assert.ok(restarted);
  assert.equal(restarted.valid({ headers: { cookie } }), false);
  assert.equal(restarted.checkPassword('new'), true);
});

test('set-password accepts a 4096-byte login form and refuses 4097 without changes', async (t) => {
  const home = tempHome(t);
  const config = path.join(home, 'config.json');
  const change = (password, language) => {
    fs.writeFileSync(config, JSON.stringify({ language }));
    return spawnSync(process.execPath, [path.join(ROOT, 'set-password.mjs')], {
      env: { ...process.env, CHATROOM_HOME: home, CHATROOM_CONFIG: config },
      input: `${password}\n${password}\n`, encoding: 'utf8', windowsHide: true,
    });
  };
  const limit = '한'.repeat(454) + 'a';
  assert.equal(Buffer.byteLength(new URLSearchParams({ password: limit }).toString()), 4096);
  assert.equal(Buffer.byteLength(new URLSearchParams({ password: limit + 'b' }).toString()), 4097);
  assert.equal(change(limit, 'ko').status, 0);
  const gate = new ExternalGate(home);
  const { status, cookie } = await login(gate, home, limit);
  assert.equal(status, 303);
  for (const [lang, pw, message] of [['ko', limit + 'b', /너무 길/], ['en', '한'.repeat(454) + '+', /too long/], ['ja', '한'.repeat(455), /長すぎ/]]) {
    const r = change(pw, lang);
    assert.equal(r.status, 1);
    assert.match(r.stdout, message);
    const again = new ExternalGate(home);
    assert.equal(again.valid({ headers: { cookie } }), true);
    assert.equal(again.checkPassword(limit), true);
  }
});

test('an external login lasts 30 days, also across a restart', async (t) => {
  const home = tempHome(t);
  const day = 86400000, start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const gate = new ExternalGate(home);
  const { status, cookie } = await login(gate, home);
  assert.equal(status, 303);
  for (const [days, valid] of [[0, true], [1 / 24, true], [29, true], [30, false]]) {
    now = start + days * day;
    for (const g of [gate, new ExternalGate(home)]) assert.equal(g.valid({ headers: { cookie } }), valid, `${days} days`);
  }
});

test('a successful external login clears earlier wrong passwords', async (t) => {
  const home = tempHome(t);
  const gate = new ExternalGate(home);
  const fail = (n) => { for (let i = 0; i < n; i++) gate.noteFail('192.0.2.1', Date.now()); };
  fail(4);
  assert.equal((await login(gate, home)).status, 303);
  fail(1);
  assert.equal((await login(gate, home)).status, 303);
  fail(5);
  assert.equal((await login(gate, home)).status, 429);
});

test('a document sent again under the same name does not replace the first one', async (t) => {
  const { saveDoc, store } = await serve(t);
  const pdf = (n) => Buffer.from('%PDF-1.7\n' + Array.from({ length: n }, (_, i) => `${i + 1} 0 obj\n<</Type/Page>>\nendobj\n`).join(''), 'latin1');
  const save = (n) => saveDoc({ name: '보고서.pdf', data: pdf(n).toString('base64') });
  assert.deepEqual([save(1), save(2), save(3)], ['files/보고서.pdf', 'files/보고서-2.pdf', 'files/보고서-3.pdf']);
  assert.deepEqual(['', '-2', '-3'].map((s) => pdfPages(fs.readFileSync(store.abs(`files/보고서${s}.pdf`)))), [1, 2, 3]);
});

test('the dev session needs approval unless the owner set requireApproval to false', () => {
  const mcp = fs.readFileSync(path.join(ROOT, 'dev-bridge', 'mcp-server.mjs'), 'utf8');
  const code = mcp.slice(mcp.indexOf('function ownerPolicy()'), mcp.indexOf('const POLICY ='));
  const policy = (config) => runInNewContext(`${code}\nownerPolicy().requireApproval`, { readConfig: () => config });
  assert.equal(policy({ dev: { requireApproval: false } }), false);
  for (const config of [{}, { dev: {} }, { dev: { requireApproval: true } }, { dev: { requireApproval: 'false' } }]) assert.equal(policy(config), true);
});

// [fork] Exercise the actual MCP session, including a policy change during a long poll.
for (const [lang, ask, free, override] of [
  ['ko', /방장 승인/, /승인 없이/, /방장 승인.*이전 지침보다 우선/],
  ['en', /host approval/, /need no approval/, /host approval.*overrides the earlier instructions/i],
  ['ja', /オーナーの承認/, /承認なし/, /オーナーの承認.*以前の指示より優先/],
]) for (const start of [false, true]) {
  test(`MCP ${lang}: approval ${start} -> ${!start} while connected`, async (t) => {
    const home = tempHome(t);
    const config = path.join(home, 'config.json');
    const setPolicy = (requireApproval) => fs.writeFileSync(config, JSON.stringify({ language: lang, dev: { requireApproval } }));
    setPolicy(start);
    let waited = false;
    const stub = http.createServer((req, res) => {
      const send = (data) => res.end(JSON.stringify(data));
      const messages = { messages: [{ id: 7, ts: 1, from: 'system', text: 'hello' }], last_id: 7 };
      switch (req.url.split('?')[0]) {
        case '/api/dev/status': return send({ room: { userName: 'owner' }, you: 'dev' });
        case '/api/dev/messages': return send(messages);
        case '/api/dev/wait':
          if (waited) return send({ timed_out: true });
          waited = true;
          setPolicy(!start);
          return send(messages);
        case '/api/dev/workspace/file': return send({ rel: 'file.md', text: 'contents' });
        default: res.writeHead(404); res.end();
      }
    });
    stub.listen(0, '127.0.0.1');
    await once(stub, 'listening');
    t.after(() => { stub.closeAllConnections(); stub.close(); });
    const child = spawn(process.execPath, [path.join(ROOT, 'dev-bridge', 'mcp-server.mjs')], {
      env: { ...process.env, CHATROOM_HOME: home, CHATROOM_CONFIG: config, CHATROOM_TOKEN: 'offline',
        CHATROOM_URL: `http://127.0.0.1:${stub.address().port}` },
      windowsHide: true, timeout: 10000,
    });
    const closed = once(child, 'close');
    t.after(async () => { child.stdin.end(); await closed; });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const reply = JSON.parse((await lines.next()).value);
      assert.equal(reply.id, id);
      assert.ok(reply.result && !reply.result.isError);
      return reply.result;
    }
    const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).content[0].text;
    const { instructions } = await rpc('initialize');
    assert.match(await call('room_read'), start ? ask : free);
    const wait = await call('room_wait', { since_id: 6 });
    const read = await call('room_read');
    const empty = await call('room_wait', { since_id: 7 });
    const file = await call('workspace_read', { path: 'file.md' });
    assert.match(wait, /hello\nlast_id: 7$/);
    assert.match(empty, /since_id=7/);
    assert.match(file, /contents$/);
    assert.match(read, ask);
    for (const result of [read, wait, empty, file]) {
      assert.doesNotMatch(result, free);
      if (!start) assert.match(result, override);
    }
    if (!start) {
      const rule = lang === 'ko' ? /도구 결과.*승인.*우선/ : /tool result.*approval.*overrides/i;
      assert.match(instructions, rule);
      const { tools } = await rpc('tools/list');
      for (const name of ['room_read', 'room_wait', 'workspace_read']) assert.match(tools.find((tool) => tool.name === name).description, rule);
    }
  });
}
