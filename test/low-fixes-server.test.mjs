// [fork] K118/K123/K116: run turns and the member route offline, with delayed saves held back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store } from '../lib/store.mjs';
import { Router } from '../lib/router.mjs';
import { MEMBERS, displayName, canGenerateImage } from '../lib/members.mjs';
import { buildBrief, buildTurn, parseAction, modelLabel } from '../lib/prompt.mjs';
import { pick, getLang } from '../lib/i18n.mjs';
import { searchHistory } from '../lib/history-search.mjs';
import { openPdf } from '../lib/pdf.mjs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const turnCode = server.slice(server.indexOf('const SPEEDS ='), server.indexOf('const MIME ='));
const start = server.indexOf("if (p === '/api/member')");
const memberRoute = server.slice(start, server.indexOf('return sendJson(res, 404', start));

function turnRoom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'low-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const calls = [], warnings = [], linked = [];
  const noop = () => {};
  store.log = noop;
  const cfg = {
    agents: { claude: { model: 'sonnet', boost: { model: 'opus' } } },
    boost: { mode: 'auto', selfCooldownSec: 0 }, historyForPrompt: 20, speed: 'normal', webSearch: true,
  };
  const adapters = { canSee: () => true, canReadPdf: () => true, maxPromptChars: () => 100000 };
  let delayed;
  const { agents, room, router, runTurn, member } = runInNewContext(turnCode + `
    function member(enabled) { const p = '/api/member', res = {}, body = { id: 'claude', enabled }; ${memberRoute} }
    ({ agents, room, router, runTurn, member })`, {
    cfg, store, fs, path, HOME_DIR: dir, adapters, AI_IDS: ['claude'], avail: { claude: true },
    Router, MEMBERS, displayName, canGenerateImage, pick, getLang, buildBrief, buildTurn, parseAction, modelLabel,
    devBridge: { notify: noop }, reminders: { list: [] }, world: { summary: () => '', look: () => 'map', begin: noop, commit: noop },
    shootWorld: async () => Buffer.from('png'), openLink: async (rel, messages) => { linked.push(messages.map((m) => m.text)); return { rel, text: 'page' }; }, searchHistory, openPdf,
    openOffice: (f, file, tx, opts) => ({ text: 'document body', images: opts.canSee ? ['picture.png'] : undefined }),
    withApiTag: (_, fn) => fn(), formatUsageLog: () => '', pushUsageSoon: noop,
    setInterval: noop, killAll: noop, abortApi: noop, sendJson: noop,
    console: { log: noop, warn: (msg) => warnings.push(msg) },
    setTimeout(fn, ms) { if (ms === 500) return delayed = fn; fn(); },
    clearTimeout() { delayed = null; },
  }, { timeout: 1000 });
  room.running = true;
  const a = agents.claude;
  const run = async (...replies) => {
    adapters.chat = async (_, brief, turn, { boost, images }) => {
      calls.push({ turn, boost, images: [...images] });
      const next = replies.shift();
      const act = typeof next === 'function' ? next(boost) : next;
      return act ? { ok: true, text: JSON.stringify(act) } : { ok: false, detail: 'offline failure' };
    };
    a.reason = 'new';
    await runTurn(a);
  };
  const flush = () => { const fn = delayed; delayed = null; fn(); };
  return { store, cfg, a, router, run, member, calls, warnings, linked, flush, saved: () => new Store(dir).state };
}

test('K118: all lookups keep the original request, skip recent hits and leave live stale detection intact', async (t) => {
  const { store, cfg, a, run, calls, linked } = turnRoom(t);
  cfg.historyForPrompt = 2;
  fs.writeFileSync(store.abs('notes.md'), 'file');
  store.addMessage({ from: 'gpt', text: 'match archive' });
  store.addMessage({ from: 'gpt', text: 'earlier' });
  const request = store.addMessage({ from: 'user', text: 'match request' });
  await run(() => {
    store.addMessage({ from: 'user', text: 'match late @Claude' });
    store.addMessage({ from: 'gpt', text: 'late reply' });
    store.addMessage({ from: 'user', text: 'late question' });
    return { world_shot: true };
  }, { world_look: 'all' }, { history_search: 'match' }, { fetch: 'https://example.invalid/' }, { open: 'notes.md' }, { messages: ['stale'] });
  assert.equal(calls.length, 6);
  assert.ok(calls[0].turn.includes('earlier') && !calls[0].turn.includes('match archive'));
  for (const { turn } of calls) {
    assert.ok(turn.includes('match request'));
    assert.ok(!/late|#4\b|#5\b|#6\b/.test(turn));
  }
  assert.equal(linked.length, 1); // [fork] N54: a link posted during the turn is not readable yet
  assert.ok(linked[0].includes('match request') && !linked[0].some((text) => /late/.test(text)));
  assert.match(calls[3].turn, /▶ #1 .*match archive/);
  assert.equal(calls[3].turn.match(/match request/g).length, 1);
  assert.equal(a.seen, request.id);
  assert.ok(!store.messages.some((m) => m.text === 'stale'));
});

test('K118: the first boosted call keeps its notice and the default fallback leaves later requests unread', async (t) => {
  const { store, a, router, run, calls } = turnRoom(t);
  const first = store.addMessage({ from: 'user', text: 'first request' });
  router.arm('claude');
  await run(() => {
    store.addMessage({ from: 'user', text: 'late request' });
    return null;
  }, { messages: ['done'] });
  const notice = store.messages.find((m) => m.kind === 'deep');
  assert.ok(calls[0].turn.includes(notice.text));
  assert.match(calls[1].turn, /first request/);
  assert.doesNotMatch(calls[1].turn, /late request/);
  assert.equal(a.seen, first.id);
});

test('K118: self-boost and fallback see the lead-in and only the original upload until the next turn', async (t) => {
  const { store, a, run, calls } = turnRoom(t);
  const upload = (file) => {
    fs.writeFileSync(store.abs(file), 'photo');
    return store.addMessage({ from: 'user', text: 'see ' + file, attach: { path: file, upload: true } });
  };
  const first = upload('first.png');
  await run(() => {
    upload('later.png');
    return { boost: 'inspect', messages: ['one moment'] };
  }, null, { messages: ['done'] });
  assert.equal(a.seen, first.id);
  assert.deepEqual(calls.map((c) => c.boost), [false, true, false]);
  for (const [i, call] of calls.entries()) {
    assert.deepEqual(call.images, [store.abs('first.png')]);
    assert.equal(call.turn.includes('one moment'), i > 0);
    assert.ok(!/see later|#2\b/.test(call.turn));
  }
  await run({ action: 'pass' });
  assert.match(calls[3].turn, /see later/);
  assert.deepEqual(calls[3].images, [store.abs('later.png')]);
});

for (const file of ['sample.pdf', 'sample.docx']) {
  test(`K123: ${file} falls back to text once on the default model after both attachment calls fail`, async (t) => {
    const { store, router, run, calls } = turnRoom(t);
    fs.writeFileSync(store.abs(file), file.endsWith('.pdf') ? '%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n' : 'mock Office');
    router.arm('claude');
    const answer = { messages: ['done'] };
    await run({ open: file }, null, null, (boost) => boost ? null : answer, answer);
    assert.deepEqual(calls.map((c) => [c.boost, c.images.length]), [[true, 0], [true, 1], [false, 1], [false, 0]]);
    assert.equal(store.messages.filter((m) => m.kind === 'error').length, 1);
    assert.equal(store.lastMessage().model, 'sonnet');
    if (file.endsWith('.docx')) assert.match(calls[3].turn, /document body/);
    await run({ open: file }, null, answer);
    assert.deepEqual(calls.slice(4).map((c) => [c.boost, c.images.length]), [[false, 0], [false, 1], [false, 0]]);
  });
}

test('K116: startup saves the initial seen before a pending message arrives', (t) => {
  const { store, saved } = turnRoom(t);
  store.addMessage({ from: 'user', text: 'pending' });
  assert.equal(saved().seen?.claude, 0);
});

test('K116: rejoin saves the position before the join notice', (t) => {
  const { store, member, saved } = turnRoom(t);
  member(false);
  const away = store.addMessage({ from: 'user', text: 'away' });
  member(true);
  store.addMessage({ from: 'user', text: 'pending again' });
  assert.equal(saved().seen.claude, away.id);
});

test('K116: turn completion saves seen and retry state before any timer runs', async (t) => {
  const { store, run, saved } = turnRoom(t);
  const first = store.addMessage({ from: 'user', text: 'append' });
  await run({ files: [{ op: 'append', path: 'a.md', content: 'once' }] });
  assert.equal(store.readFile('a.md').text, 'once');
  assert.equal(saved().seen?.claude, first.id);
  const pending = store.addMessage({ from: 'user', text: 'pending' });
  await run(null);
  const state = saved();
  assert.equal(state.seen.claude, pending.id - 1);
  assert.equal(state.turnRetries.claude.counts[pending.id], 1);
});

test('K116: failed synchronous save releases the member, logs and retries after 500 ms', async (t) => {
  const { store, a, run, member, saved, flush, warnings } = turnRoom(t);
  const msg = store.addMessage({ from: 'user', text: 'hello' });
  const save = store.saveState;
  store.saveState = () => { throw new Error('ENOSPC'); };
  await run({ messages: ['ok'] });
  assert.deepEqual([a.busy, a.status, a.lastError, a.seen], [false, 'idle', '', msg.id]);
  assert.match(warnings.join(' '), /ENOSPC/);
  store.saveState = save;
  flush();
  assert.equal(saved().seen.claude, msg.id);
  store.saveState = () => { throw new Error('EIO'); };
  member(true);
  assert.doesNotThrow(flush);
  assert.match(warnings.at(-1), /EIO/);
});

test('R10: a second world_shot is still a pending lookup, so the file work beside it is held back', async (t) => {
  const { store, a, run, calls } = turnRoom(t);
  fs.writeFileSync(store.abs('keep.md'), 'keep');
  store.addMessage({ from: 'user', text: 'look around' });
  await run({ world_shot: true }, { world_shot: { night: true }, messages: ['done'], files: [{ op: 'delete', path: 'keep.md' }] });
  assert.equal(calls.length, 2);
  assert.equal(a.lastError, '');
  assert.ok(store.messages.some((m) => m.text === 'done'));
  assert.ok(fs.existsSync(store.abs('keep.md')));
});
