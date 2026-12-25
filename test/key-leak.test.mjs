// [fork] Offline: a key or token never reaches an error text, the member log or the dev session,
// not even its first half. Fake keys, mocked fetch, a stand-in agy, a local stub server.
import { spawn } from 'node:child_process'; // before the guard replaces it: the MCP bridge is our own script
import http from 'node:http';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const realSpawn = spawn;
const { KEY, json, assertNoBlockedCalls } = await import('../test-support/gemini-offline-guard.mjs');
const { geminiChat, geminiImage, formatUsageLog } = await import('../lib/gemini-api.mjs');
const { claudeChat, openaiChat, xaiChat, openaiImage, xaiImage } = await import('../lib/provider-api.mjs');
const { Adapters } = await import('../lib/agents.mjs');
afterEach(assertNoBlockedCalls);

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CUT = `${'x'.repeat(280)}${KEY}`; // the 300-character cut falls inside the key
const clean = (s) => { for (const part of [KEY.slice(0, 8), KEY.slice(-8)]) assert.equal(String(s).includes(part), false, `key left in: ${s}`); };
const reply = (t, make) => t.mock.method(globalThis, 'fetch', async () => make());
const args = { key: KEY, model: 'm', prompt: 'p', outDir: os.tmpdir() };
const vertex = { ...args, key: undefined, vertex: { project: 'p', getToken: async () => KEY } };

for (const [name, call, ok, done] of [
  ['claude', claudeChat, (s) => ({ content: [{ type: 'text', text: 'hi' }], stop_reason: s }), 'end_turn'],
  ['openai', openaiChat, (s) => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }], status: s }), 'completed'],
  ['xai', xaiChat, (s) => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }], status: s }), 'completed'],
]) {
  test(`${name}: the status in the usage log has no key, and is still judged as sent`, async (t) => {
    let status = `odd ${KEY}`;
    reply(t, () => json(ok(status)));
    const odd = await call(args);
    assert.equal(odd.usage.status, 'odd ***');
    clean(formatUsageLog(odd.usage));
    clean(odd.detail);
    status = done;
    const fine = await call(args);
    assert.deepEqual([fine.ok, fine.usage.status, fine.detail], [true, done, '']);
    const judged = await call({ ...args, key: done }); // the verdict uses the status as sent, not the blanked one
    assert.deepEqual([judged.ok, judged.detail], [true, '']);
  });
}

for (const [name, call, a] of [
  ['claude', claudeChat, args], ['openai', openaiChat, args], ['xai', xaiChat, args], ['gemini', geminiChat, args], ['vertex', geminiChat, vertex],
  ['openai image', openaiImage, args], ['xai image', xaiImage, args], ['gemini image', geminiImage, args], ['vertex image', geminiImage, vertex],
]) {
  test(`${name}: a plain-text error page is cut after the key is gone`, async (t) => {
    reply(t, () => new Response(CUT, { status: 502 }));
    const r = await call(a);
    assert.equal(r.ok, false);
    assert.match(r.detail, /^HTTP 502 x+\*\*\*$/);
  });
}

for (const [name, call, a, body] of [
  ['gemini errors[]', geminiChat, args, { status: 'failed', errors: [{ message: CUT }] }],
  ['gemini image errors[]', geminiImage, args, { status: 'failed', errors: [{ message: CUT }] }],
  ['gemini image note', geminiImage, args, { steps: [{ type: 'model_output', content: [{ type: 'text', text: CUT }] }] }],
  ['vertex image note', geminiImage, vertex, { candidates: [{ content: { parts: [{ text: CUT }] } }] }],
]) {
  test(`${name}: cut after the key is gone`, async (t) => {
    reply(t, () => json(body));
    const r = await call(a);
    assert.equal(r.ok, false);
    assert.match(r.detail, /x\*\*\*/);
    clean(r.detail);
  });
}

test('agy on auth "apikey": the key it was given is blanked in its output', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'key-leak-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), `GEMINI_API_KEY=${KEY}\n`);
  let stdout, keep; // keep: how much of the end of stderr goes into the detail
  t.mock.method(childProcess, 'spawn', (cmd, argv, { env }) => {
    const child = Object.assign(new EventEmitter(), { pid: 4321, stdout: new EventEmitter(), stderr: new EventEmitter() });
    child.stdin = Object.assign(new EventEmitter(), { end() {} });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      child.stderr.emit('data', Buffer.from(env.GEMINI_API_KEY + 'y'.repeat(keep - 10))); // the cut falls inside the key
      child.emit('close', 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const adapters = new Adapters(root, { bins: { claude: 'claude', codex: 'codex', grok: 'grok', agy: 'agy' },
    agents: { claude: {}, gpt: {}, grok: {}, gemini: { model: 'm', auth: 'apikey' } } });
  [stdout, keep] = [`not json ${KEY}`, 600];
  const plain = await adapters.chat('gemini', 'brief', 'turn');
  assert.equal(plain.text, 'not json ***');
  assert.match(plain.detail, /^exit=1 \*\*\*y+$/);
  [stdout, keep] = [JSON.stringify({ response: `said ${KEY}`, status: `ERROR ${KEY}`, conversation_id: 'c1' }), 500];
  const parsed = await adapters.chat('gemini', 'brief', 'turn');
  assert.equal(parsed.text, 'said ***');
  assert.match(parsed.detail, /y\nstatus=ERROR \*\*\*$/);
  assert.equal(adapters.sessions.gemini.id, 'c1');
  clean(parsed.detail);
  keep = 400;
  assert.match((await adapters.image('gemini', 'a cat')).detail, /^exit=1 \*\*\*y+$/);
});

for (const [name, token, says] of [
  ['a server error', KEY, /bad Bearer \*\*\*$/],
  ['a header fetch refuses and quotes', `${KEY}\nsecond-line\n`, /./],
]) {
  test(`dev bridge: ${name} does not show the token`, async (t) => {
    const stub = http.createServer((req, res) => { res.writeHead(500); res.end(JSON.stringify({ error: `bad ${req.headers.authorization}` })); });
    stub.listen(0, '127.0.0.1');
    await once(stub, 'listening');
    t.after(() => { stub.closeAllConnections(); stub.close(); });
    const child = realSpawn(process.execPath, [path.join(ROOT, 'dev-bridge', 'mcp-server.mjs')], {
      env: { ...process.env, CHATROOM_CONFIG: path.join(os.tmpdir(), 'no-such-config.json'), CHATROOM_TOKEN: token, CHATROOM_URL: `http://127.0.0.1:${stub.address().port}` },
      windowsHide: true, timeout: 10000,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) child.stdin.end(); });
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"workspace_list","arguments":{}}}\n');
    await once(child, 'close');
    const { result } = JSON.parse(out);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, says);
    clean(out);
    assert.equal(out.includes('second-line'), false);
  });
}
