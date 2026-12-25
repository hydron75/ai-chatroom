// [fork] Offline: what the member CLIs are started with, using a stand-in for child_process.spawn.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { PNG } from '../test-support/gemini-fixtures.mjs';
const { Adapters, run, running } = await import('../lib/agents.mjs');
const { parseAction } = await import('../lib/prompt.mjs');
afterEach(assertNoBlockedCalls);

// play(child, args, opts) decides what the stand-in CLI prints and when it ends.
function fakeSpawn(t, play) {
  const calls = [];
  t.mock.method(childProcess, 'spawn', (cmd, args, opts) => {
    const child = Object.assign(new EventEmitter(), { pid: 4321, stdout: new EventEmitter(), stderr: new EventEmitter() });
    child.stdin = Object.assign(new EventEmitter(), { end() {} });
    calls.push({ cmd, args, opts, child });
    if (play) setImmediate(() => { child.stdout.emit('data', Buffer.from(play(child, args, opts) ?? 'ok')); child.emit('close', 0); });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return calls;
}

function cliRoom(t, agents = {}, more = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const photo = path.join(root, 'sheet.png');
  fs.writeFileSync(photo, PNG);
  const adapters = new Adapters(root, {
    bins: { claude: 'claude', codex: 'codex', grok: 'grok', agy: 'agy' },
    agents: { claude: { model: 'm' }, gpt: { model: 'm' }, grok: { model: 'm' }, gemini: { model: 'm' }, ...agents }, ...more,
  });
  return { root, photo, adapters };
}
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('Claude CLI: every tool is off, and web search turns on only WebSearch', async (t) => {
  const calls = fakeSpawn(t, (child, args) => args.includes('stream-json') ? '{"type":"result","result":"ok"}\n' : 'ok');
  for (const webSearch of [false, true]) {
    const { adapters, photo } = cliRoom(t, {}, { webSearch });
    for (const images of [[], [photo]]) {
      calls.length = 0;
      assert.equal((await adapters.chat('claude', 'brief', 'turn', { images })).ok, true);
      const { args } = calls[0];
      assert.ok(args.includes('--tools'));
      assert.equal(after(args, '--tools'), webSearch ? 'WebSearch' : '');
      assert.equal(args.includes('--allowedTools'), webSearch);
      if (webSearch) assert.equal(after(args, '--allowedTools'), 'WebSearch');
      assert.ok(args.includes('--strict-mcp-config'));
    }
  }
});

test('Grok CLI: image_edit opens only with imageEdit true, whatever seePhotos says', async (t) => {
  const calls = fakeSpawn(t, (child, args, { cwd }) => { fs.writeFileSync(path.join(cwd, 'out.png'), PNG); });
  for (const [set, tool] of [[{}, 'image_gen'], [{ imageEdit: false }, 'image_gen'], [{ seePhotos: true }, 'image_gen'], [{ imageEdit: true }, 'image_edit']]) {
    const { adapters, photo } = cliRoom(t, { grok: { model: 'm', ...set } });
    calls.length = 0;
    assert.equal((await adapters.image('grok', 'a cat', { refSheet: photo })).ok, true);
    const { args, opts } = calls[0];
    assert.deepEqual([after(args, '--tools'), after(args, '--allow')], [tool, tool], JSON.stringify(set));
    assert.equal(fs.existsSync(path.join(opts.cwd, 'ref-sheet.png')), tool === 'image_edit');
  }
});

test('agy: a denied tool with nothing said is a pass, not a failed call', async (t) => {
  fakeSpawn(t, () => JSON.stringify({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_url' }] }));
  const r = await cliRoom(t).adapters.chat('gemini', 'brief', 'turn');
  assert.equal(r.ok, true, r.detail);
  assert.equal(parseAction(r.text).action, 'pass');
});

test('a CLI that runs past its time limit is killed', { timeout: 5000 }, async (t) => {
  const calls = fakeSpawn(t);
  const killed = [];
  const end = (pid) => { killed.push(Math.abs(Number(pid))); calls[0].child.emit('close', null); return true; };
  t.mock.method(process, 'kill', end);
  t.mock.method(childProcess, 'execFile', (cmd, args) => end(args[1])); // taskkill on Windows
  syncBuiltinESMExports();
  // Without the kill nothing ends the stand-in, so give up on it instead of hanging.
  const giveUp = setTimeout(() => calls[0].child.emit('close', 0), 2000);
  const r = await run('cli', [], { timeoutMs: 20 });
  clearTimeout(giveUp);
  assert.deepEqual([killed, r.code, r.timedOut, running.size], [[4321], -2, true, 0]);
});
