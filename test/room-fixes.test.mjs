// [fork] Offline tests for the 2026-12-18 room fixes: replies that were dropped by the
// action check, a broken config.json, and cancelling in-flight API calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseAction } from '../lib/prompt.mjs';
import { postJson, withApiTag, abortApi } from '../lib/gemini-api.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseAction: a reply with only a reaction, files, build or world_look is kept', () => {
  for (const obj of [
    { react: { id: 3, emoji: '👍' } },
    { files: [{ path: 'a.md', content: 'x' }] },
    { build: [{ x: 1 }] },
    { world_look: 'all' },
    { note_add: '메모' },
  ]) {
    assert.deepEqual(parseAction(`설명\n${JSON.stringify(obj)}`), obj);
  }
  assert.equal(parseAction('{"foo": 1}'), null, 'unknown keys only: still dropped');
  assert.equal(parseAction('[1,2]'), null);
});

test('parseAction: plain prose becomes up to 4 messages; pass, broken JSON and huge dumps stay dropped', () => {
  const a = parseAction('첫 문단입니다.\n\n둘째 문단.\n\n셋째.\n\n넷째.\n\n다섯째.');
  assert.equal(a.action, 'say');
  assert.equal(a.plain, true);
  assert.deepEqual(a.messages, ['첫 문단입니다.', '둘째 문단.', '셋째.', '넷째.\n\n다섯째.']);
  assert.equal(parseAction('pass'), null);
  assert.equal(parseAction('패스'), null);
  assert.equal(parseAction('{"action": "say", "messages": ["끊김'), null);
  assert.equal(parseAction('가'.repeat(4001)), null);
  assert.equal(parseAction('   '), null);
});

test('abortApi cancels only the tagged in-flight request and reports it as cancelled, not a timeout', async (t) => {
  t.mock.method(globalThis, 'fetch', (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const req = (tag) => withApiTag(tag, () => postJson({ url: 'https://example.invalid/', headers: {}, body: {}, secret: 'k', timeoutMs: 5000 }));
  const claude = req('claude');
  const gpt = req('gpt');
  abortApi('claude');
  const r1 = await claude;
  assert.equal(r1.ok, false);
  assert.equal(r1.cancelled, true);
  assert.equal(r1.timedOut, undefined);
  abortApi(); // everything left (stopping the room)
  const r2 = await gpt;
  assert.equal(r2.cancelled, true);
});

test('a config.json that cannot be parsed stops the server instead of starting on the defaults', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of [['comma.json', '{"agents": {"claude": {"auth": "api",}}}'], ['array.json', '[]'], ['value.json', '{"userName": SECRETVALUE}']]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text);
    const env = { ...process.env, CHATROOM_CONFIG: file, CHATROOM_HOME: dir, PORT: '0' };
    for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'NODE_OPTIONS']) delete env[k];
    const r = spawnSync(process.execPath, ['server.mjs'], { cwd: ROOT, env, encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.equal(r.status, 1, `${name}: exit code (stderr: ${r.stderr})`);
    assert.match(r.stderr, /\[config\] could not read/);
    assert.doesNotMatch(r.stderr, /SECRETVALUE/, 'config values never echoed');
  }
});
