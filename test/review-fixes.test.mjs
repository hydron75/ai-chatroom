// [fork] Offline regression tests for review fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { World } from '../lib/world.mjs';

function tempWorld(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-world-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const world = new World(dir, []);
  t.after(() => {
    world.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return world;
}

test('K060: equal unsafe box endpoints cannot stall any loop axis', (t) => {
  const world = tempWorld(t);
  const huge = 2 ** 53;
  const ops = [
    { op: 'fill', from: [huge, 1, 0], to: [huge, 1, 0], block: 'stone' },
    { op: 'hollow', from: [0, huge, 0], to: [0, huge, 0], block: 'stone' },
    { op: 'remove', from: [0, 1, huge], to: [0, 1, huge] },
  ];
  // A node:test timeout alone cannot interrupt a synchronous loop.
  const r = runInNewContext("world.apply(ops, 'gpt')", { world, ops }, { timeout: 500 });
  assert.deepEqual(r.changes, []);
  assert.equal(r.notes.length, 3);
});

test('K060: reject unsafe and outside coordinates but keep numeric strings and rounding', (t) => {
  const world = tempWorld(t);
  const r = world.apply([
    { op: 'place', at: ['2', '1', '3'], block: 'stone' },
    { op: 'place', at: [4.4, '1', '3.6'], block: 'brick' }, // rounds to 4,1,4 as before
    { op: 'place', at: [2 ** 53, 1, 3], block: 'brick' },
    { op: 'sign', at: [0, 0, 0], text: 'bad' },
  ], 'gpt');
  assert.deepEqual(r.changes, [[2, 1, 3, 'stone'], [4, 1, 4, 'brick']]);
  assert.equal(r.signs, 0);
  assert.equal(r.notes.length, 2);
});

test('K060: report disjoint boxes and clip overlapping boxes without adding hollow faces', (t) => {
  const world = tempWorld(t);
  const r = world.apply([
    { op: 'fill', from: [-2, 1, 0], to: [-1, 1, 0], block: 'brick' },
    { op: 'hollow', from: [0, 32, 0], to: [1, 33, 1], block: 'brick' },
    { op: 'remove', from: [0, 1, 48], to: [0, 1, 49] },
    { op: 'fill', from: [1, 1, 47], to: [-1, 0, 48], block: 'stone' },
  ], 'gpt');
  assert.deepEqual(r.changes, [[0, 1, 47, 'stone'], [1, 1, 47, 'stone']]);
  assert.equal(r.notes.length, 3);
  const removed = world.apply({ op: 'remove', from: [0, 1, 47], to: [-1, 1, 49] }, 'gpt');
  assert.deepEqual(removed.changes, [[0, 1, 47, null]]);
  world.apply({ op: 'hollow', from: [-1, 1, 0], to: [1, 3, 2], block: 'glass' }, 'gpt');
  assert.equal(world.blocks.has('0,2,1'), false);
  assert.equal(world.blocks.get('1,2,1'), 'glass');
});

// [fork] K011: run the scheduler and turns without loading config or starting the server.
import { Store } from '../lib/store.mjs';
import { Router } from '../lib/router.mjs';
import { MEMBERS, mentions, atMentions, displayName, canGenerateImage } from '../lib/members.mjs';
import { buildBrief, buildTurn, parseAction, modelLabel } from '../lib/prompt.mjs';
import { pick, getLang } from '../lib/i18n.mjs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const turnCode = server.slice(server.indexOf('const SPEEDS ='), server.indexOf('const MIME ='));
const failed = { ok: false, text: '', detail: '503' };

function turnRoom(t, chat, ids = ['gemini'], resume, boost) {
  const dir = resume?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'review-turn-'));
  const store = new Store(dir);
  const world = new World(dir, ids);
  if (!resume) {
    t.after(() => { world.flush(); fs.rmSync(dir, { recursive: true, force: true }); });
    store.addMessage({ from: 'gpt', text: 'earlier' });
  }
  let now = resume?.now ?? Date.now();
  const noop = () => {};
  const cfg = {
    agents: Object.fromEntries(ids.map((id) => [id, { model: 'test', boost }])),
    speed: 'normal', boost: { mode: boost ? 'auto' : 'off' }, dev: {}, historyForPrompt: 20, maxInFlight: 3,
    spark: { afterSec: [900, 900], maxWaitSec: 900, backoff: 1 },
  };
  const api = runInNewContext(turnCode + '\n({ agents, tick, startRoom, stopRoom, room })', {
    cfg, store, world, fs, path, HOME_DIR: dir, AI_IDS: ids, avail: Object.fromEntries(ids.map((id) => [id, true])),
    Router, MEMBERS, mentions, atMentions, displayName, canGenerateImage, pick, getLang,
    buildBrief, buildTurn, parseAction, modelLabel, reminders: { list: [] }, devBridge: { notify: noop },
    Date: class extends Date { static now() { return now; } },
    setInterval: noop, clearTimeout: noop, setTimeout: (fn) => fn(), killAll: noop, abortApi: noop,
    adapters: { chat, canSee: () => true, canReadPdf: () => false, maxPromptChars: () => 100000 },
    withApiTag: (id, fn) => fn(), formatUsageLog: () => '', pushUsageSoon: noop, shootWorld: async () => Buffer.alloc(1),
  });
  api.startRoom();
  const advance = async (ms) => {
    now += ms;
    api.tick();
    await new Promise(setImmediate);
  };
  const send = (from = 'user') => store.addMessage({ from, text: 'hello', ts: now });
  const start = async () => {
    const request = send();
    await advance(0);
    await advance(3000);
    return request;
  };
  const reload = () => turnRoom(t, chat, ids, { dir, now });
  return { ...api, a: api.agents.gemini, start, advance, send, store, world, reload };
}

test('K011: a 503 leaves the host request unread until back-off, then a reply handles it once', async (t) => {
  const { a, start, advance, store } = turnRoom(t, async () => a.calls === 1 ? failed : { ok: true, text: 'answer' });
  const request = await start();
  assert.equal(a.calls, 1);
  assert.ok(a.seen < request.id);
  await advance(19999);
  assert.equal(a.calls, 1);
  await advance(1);
  assert.equal(a.seen, request.id);
  await advance(60000);
  assert.equal(a.calls, 2);
  assert.deepEqual(store.after(request.id).map((m) => m.text), ['answer']);
});

test('K011: a boosted turn whose boost and default calls both fail is retried too', async (t) => {
  let down = true;
  const { a, advance, store } = turnRoom(t, async () => down ? failed : { ok: true, text: 'answer' }, ['gemini'], undefined, { model: 'big' });
  const request = store.addMessage({ from: 'user', text: '@Gemini 이 코드 버그 고쳐줘' });
  await advance(0);
  await advance(3000);
  assert.equal(a.calls, 2);
  assert.ok(a.seen < request.id);
  down = false;
  await advance(20000);
  assert.equal(a.calls, 3);
  assert.ok(a.seen >= request.id);
  assert.equal(store.messages.at(-1).text, 'answer');
});

test('K011: timeout, rejected and failed calls share three retries despite intervening chat', async (t) => {
  const { a, start, send, advance, store } = turnRoom(t, async () => {
    if (a.calls === 1) throw new Error('timeout');
    if (a.calls === 2) throw new Error('connection reset');
    return { ok: false, text: '', timedOut: true, detail: 'timeout' };
  });
  const request = await start();
  for (const delay of [20000, 40000, 80000]) {
    assert.ok(a.seen < request.id);
    assert.equal(a.offlineUntil - a.lastEnd, delay);
    send('gpt');
    await advance(delay);
  }
  assert.equal(a.seen, store.lastId);
  await advance(160000);
  await advance(15000);
  assert.equal(a.calls, 4);
});

test('K011: a pass or an unparseable reply is an answer, not a failed call', async (t) => {
  for (const text of ['pass', '{"action":']) {
    const { a, start, advance } = turnRoom(t, async () => ({ ok: true, text }));
    const request = await start();
    assert.equal(a.calls, 1);
    assert.equal(a.seen, request.id);
    await advance(400000);
    assert.equal(a.calls, 1);
  }
});

test('K011: overlapping host requests have separate budgets per message and member', async (t) => {
  const { a, agents, start, send, advance } = turnRoom(t, async (id) =>
    id === 'gpt' ? { ok: true, text: '{"action":"pass"}' } : failed, ['gemini', 'gpt']);
  const first = await start();
  assert.equal(agents.gpt.seen, first.id);
  const second = send();
  await advance(20000);
  await advance(3000);
  await advance(37000);
  await advance(80000);
  assert.equal(a.calls, 4);
  assert.equal(a.seen, first.id);
  await advance(160000);
  assert.equal(a.seen, second.id);
  assert.equal(a.calls, 5);
  assert.equal(agents.gpt.calls, 2);
});

test('K011: a retry that posts a world shot is final even if its follow-up fails', async (t) => {
  const { a, start, advance, store } = turnRoom(t, async () =>
    a.calls === 2 ? { ok: true, text: '{"world_shot":true}' } : failed);
  const request = await start();
  await advance(20000);
  await advance(60000);
  assert.equal(store.messages.filter((m) => m.attach?.shot).length, 1);
  assert.equal(a.calls, 3);
  assert.equal(a.seen, request.id);
});

test('K011: a retry that edits a file is final even if a later build throws', async (t) => {
  const { a, start, advance, store, world } = turnRoom(t, async () => a.calls === 1 ? failed : {
    ok: true, text: '{"files":[{"op":"append","path":"a.md","content":"once"}],"build":[{}]}',
  });
  world.apply = () => { throw new Error('build failed'); };
  const request = await start();
  await advance(20000);
  await advance(60000);
  assert.equal(a.calls, 2);
  assert.equal(a.lastError, 'build failed');
  assert.equal(store.readFile('a.md').text, 'once');
  assert.equal(a.seen, request.id);
});

test('K011: stopping the room or removing the member during a retry consumes the request', async (t) => {
  for (const stop of [true, false]) {
    const r = turnRoom(t, async () => {
      if (r.a.calls === 2) {
        if (stop) { r.stopRoom(); r.startRoom(); }
        else r.room.enabled.gemini = false;
      }
      return failed;
    });
    const request = await r.start();
    await r.advance(20000);
    assert.equal(r.a.seen, request.id);
    r.room.enabled.gemini = true;
    await r.advance(60000);
    assert.equal(r.a.calls, 2);
  }
});

test('K011: stopping during back-off cancels only the pending request', async (t) => {
  const r = turnRoom(t, async () => failed);
  const first = await r.start();
  assert.ok(r.a.seen < first.id);
  const second = r.send();
  r.stopRoom();
  r.startRoom();
  assert.equal(r.a.seen, first.id);
  await r.advance(0);
  await r.advance(8000); // normal speed's cooldown still applies after reopening
  assert.equal(r.a.calls, 2);
  assert.ok(r.a.seen < second.id);
});

test('K011: a host message arriving during a failed peer turn keeps its full retry budget', async (t) => {
  const r = turnRoom(t, async () => {
    if (r.a.calls === 1) r.send();
    return failed;
  });
  const peer = r.send('gpt');
  await r.advance(0);
  await r.advance(12000);
  assert.equal(r.a.seen, peer.id);
  await r.advance(20000);
  await r.advance(3000);
  for (const delay of [40000, 80000, 160000]) await r.advance(delay);
  assert.equal(r.a.calls, 5);
  assert.equal(r.a.seen, r.store.lastId);
  assert.equal(r.a.offlineUntil - r.a.lastEnd, 300000);
});

test('K011: a failed response without text keeps its deadline and retry count across reloads', async (t) => {
  const original = turnRoom(t, async () => ({ ok: false, detail: '503' }));
  const request = await original.start();
  const r = original.reload();
  await r.advance(19999);
  assert.equal(r.a.calls, 0);
  await r.advance(1);
  assert.equal(r.a.calls, 1);
  assert.ok(r.a.seen < request.id);
  await r.advance(40000);
  await r.advance(80000);
  assert.equal(r.a.calls, 3);
  assert.equal(r.a.seen, request.id);
});

// [fork] K003: run the upload and startup paths with real adapters and an offline transport.
import { Adapters } from '../lib/agents.mjs';
import { abortApi } from '../lib/gemini-api.mjs';

function photoRoom(t, reply) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-photo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root);
  fs.writeFileSync(store.abs('p.png'), 'offline photo');
  const photo = () => store.addMessage({ from: 'user', attach: { path: 'p.png', upload: true } });
  const cfg = { agents: { claude: { auth: 'api' }, gpt: { auth: 'api' }, grok: {} }, boost: { mode: 'off' } };
  const adapters = Object.assign(Object.create(Adapters.prototype), { root, cfg, bins: {}, apiKey: () => 'offline' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    const id = url.includes('anthropic.com') ? 'claude' : 'gpt';
    calls.push({ id, signal });
    await Promise.resolve();
    signal.throwIfAborted();
    return reply ? reply(id) : Response.json({ content: [{ type: 'text', text: 'a cat' }] });
  });
  const descriptions = server.slice(server.indexOf('const DESC_WAIT_MS'), server.indexOf('function trustedPost('));
  const startup = server.slice(server.indexOf('// Photos posted before'), server.indexOf('setInterval(tick,'));
  const api = runInNewContext(turnCode + descriptions + '\nconst backfill = () => ' + startup +
    '\n({ room, startRoom, stopRoom, describeUpload, backfill })', {
    cfg, store, fs, adapters, abortApi, Router, MEMBERS, canGenerateImage, getLang, devBridge: {},
    AI_IDS: Object.keys(cfg.agents), avail: { claude: true, gpt: true, grok: true }, setInterval() {}, killAll() {},
  });
  return { ...api, adapters, photo, calls, store };
}

for (const mode of ['upload', 'backfill']) {
  test(`K003: ${mode} runs only while an enabled member cannot see photos`, async (t) => {
    const r = photoRoom(t);
    const photos = Array.from({ length: mode === 'upload' ? 1 : 6 }, r.photo);
    const run = mode === 'upload' ? () => r.describeUpload(photos[0]) : r.backfill;
    r.room.enabled.grok = false;
    await run();
    r.room.enabled.grok = true;
    r.adapters.cfg.agents.grok.seePhotos = true;
    await run();
    assert.equal(r.calls.length, 0);
    r.adapters.cfg.agents.grok.seePhotos = false;
    await run();
    assert.equal(r.calls.length, mode === 'upload' ? 1 : 5);
    assert.deepEqual(photos.filter((m) => m.attach.desc === 'a cat'), photos.slice(-5));
  });
}

test('K003: stopping mid-backfill aborts the request, fallback and remaining photos even on restart', async (t) => {
  const r = photoRoom(t);
  const photos = Array.from({ length: 6 }, r.photo);
  r.startRoom();
  const pending = r.backfill();
  r.stopRoom();
  r.startRoom();
  await pending;
  assert.equal(r.calls[0].signal.aborted, true);
  assert.deepEqual(r.calls.map((c) => c.id), ['claude']);
  assert.ok(photos.every((m) => !m.attach.desc));
});

test('K003: a late upload result cannot be saved after a stop and restart', async (t) => {
  const r = photoRoom(t);
  const msg = r.photo();
  r.startRoom();
  const pending = r.describeUpload(msg);
  await Promise.resolve(); // the transport has already accepted the response
  r.stopRoom();
  r.startRoom();
  await pending;
  assert.equal(msg.attach.desc, undefined);
});

test('K003: only an ordinary failure with a remaining need may fall back to the GPT API', async (t) => {
  const r = photoRoom(t, (id) => id === 'claude' ? new Response('', { status: 503 }) :
    Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'a dog' }] }] }));
  r.startRoom();
  const pending = r.describeUpload(r.photo());
  r.room.enabled.grok = false;
  await pending;
  assert.deepEqual(r.calls.map((c) => c.id), ['claude']);
  r.room.enabled.grok = true;
  const msg = r.photo();
  await r.describeUpload(msg);
  assert.deepEqual(r.calls.map((c) => c.id), ['claude', 'claude', 'gpt']);
  assert.equal(msg.attach.desc, 'a dog');
});

test('K003: provider cancellation reaches the photo request and ends the chain', async (t) => {
  const r = photoRoom(t);
  for (const id of ['claude', 'gpt']) {
    const pending = r.adapters.describeImage(r.store.abs('p.png'));
    abortApi(id);
    const result = await pending;
    assert.equal(r.calls.at(-1).signal.aborted, true);
    assert.equal(result.cancelled, true);
    r.adapters.cfg.agents.claude.auth = 'cli';
  }
  assert.deepEqual(r.calls.map((c) => c.id), ['claude', 'gpt']);
});

// [fork] K002/K006/K007: run real turns and the member route with controlled waits.
import { EventEmitter } from 'node:events';
import { when } from '../lib/prompt.mjs';
import { Reminders } from '../lib/reminders.mjs';
import * as taggedApi from '../lib/gemini-api.mjs';

// [fork] K108: real 2x2 PNG without importing the Gemini suite's global offline mocks.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGMM6DnBwMDAxMDAwMDAAAATYgGoi/w1rQAAAABJRU5ErkJggg==', 'base64');
const { geminiChat, geminiImage, withApiTag, currentApiTag } = taggedApi;
const memberStart = server.indexOf("if (p === '/api/member')");
const memberRoute = server.slice(memberStart, server.indexOf('return sendJson(res, 404', memberStart));
const flushTurn = () => new Promise(setImmediate);
const reply = (act) => ({ ok: true, text: JSON.stringify(act) });

function cancellationRoom(t, id = 'gemini') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-cancel-'));
  const store = new Store(root);
  const world = new World(root, [id]);
  t.after(() => { world.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const cfg = {
    agents: { [id]: { model: 'test', auth: 'api', boost: { model: 'boost' } } },
    speed: 'normal', boost: { mode: 'auto', selfCooldownSec: 0 }, historyForPrompt: 20, imageCooldownSec: 0,
  };
  const adapters = Object.assign(Object.create(Adapters.prototype), { root, cfg, apiKey: () => 'offline' });
  const noop = () => {};
  const ctx = {
    cfg, store, world, fs, path, HOME_DIR: root, AI_IDS: [id], avail: { [id]: true }, adapters,
    Router, MEMBERS, displayName, canGenerateImage, pick, getLang, buildBrief, buildTurn, parseAction, modelLabel,
    reminders: new Reminders(root), when, devBridge: { notify: noop }, abortApi, withApiTag, killAll: noop,
    formatUsageLog: () => '', pushUsageSoon: noop, clearTimeout: noop, setInterval: noop, sendJson: noop,
    setTimeout(fn, ms) { if (ms === 500) fn(); else ctx.finishTyping = fn; },
  };
  const api = runInNewContext(turnCode + `
    function member(body) { const p = '/api/member', res = {}; ${memberRoute} }
    ({ agents, startRoom, stopRoom, runTurn, member })`, ctx);
  api.startRoom();
  const a = api.agents[id];
  const run = (...actions) => {
    adapters.chat = async () => actions.shift() ?? reply({ action: 'pass' });
    a.reason = 'urgent';
    return api.runTurn(a);
  };
  const cancel = (mode) => {
    if (mode === 'rejoin') {
      api.member({ id, enabled: false });
      api.member({ id, enabled: true });
    } else {
      api.stopRoom();
      if (mode === 'restart') api.startRoom();
    }
  };
  return { ctx, store, world, a, run, cancel, runTurn: api.runTurn, member: api.member };
}

for (const mode of ['stop', 'restart', 'rejoin']) {
  test(`K002: ${mode} during typing cancels the message and all remaining actions`, async (t) => {
    const { ctx, store, world, a, run, cancel } = cancellationRoom(t);
    let images = 0;
    ctx.adapters.image = async () => { images++; return failed; };
    fs.writeFileSync(store.abs('keep.md'), 'keep');
    fs.writeFileSync(store.abs('src.png'), 'image');
    const later = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) + 'T12:00';
    const pending = run(reply({
      messages: ['old'], files: [{ op: 'delete', path: 'keep.md' }], show: 'src.png',
      build: [{ op: 'place', at: [2, 1, 3], block: 'stone' }], schedule: { at: later, text: 'later' },
      sticker_save: { from: 'src.png', to: 'stickers/copy.png' }, sticker: 'stickers/copy.png', image: 'draw',
    }));
    await flushTurn();
    assert.equal(a.status, 'typing');
    cancel(mode);
    const before = store.lastId;
    ctx.finishTyping();
    await pending;
    assert.deepEqual({
      posts: store.after(before).length, files: store.listFiles().map((f) => f.path).sort(),
      built: world.blocks.has('2,1,3'), reminders: ctx.reminders.list.length, images,
    }, { posts: 0, files: ['keep.md', 'src.png'], built: false, reminders: 0, images: 0 });
    assert.equal(a.busy, false);
    assert.equal(a.offlineUntil, 0);
  });
}

test('K002: a late follow-up cannot react or edit notes after rejoin, but a new turn can', async (t) => {
  const { store, a, run, cancel } = cancellationRoom(t);
  const msg = store.addMessage({ from: 'user', text: 'hello' });
  const action = reply({ react: { id: msg.id, emoji: '👍' }, note_add: 'note' });
  const later = Promise.withResolvers();
  const pending = run(reply({ world_look: 'all' }), later.promise);
  await flushTurn();
  assert.equal(a.calls, 2);
  cancel('rejoin');
  later.resolve(action);
  await pending;
  assert.deepEqual(msg.reactions, {});
  assert.equal(store.readNote(a.id), '');
  await run(action);
  assert.deepEqual(msg.reactions, { '👍': [a.id] });
  assert.equal(store.readNote(a.id).trim(), 'note');
});

test('K007: cancelling the self-boost lead-in prevents the notice and second call', async (t) => {
  const { ctx, a, store, run, cancel } = cancellationRoom(t);
  const pending = run(reply({ boost: 'think', messages: ['wait'] }));
  await flushTurn();
  assert.equal(a.status, 'typing');
  cancel('restart');
  ctx.finishTyping();
  await pending;
  assert.equal(a.calls, 1);
  assert.equal(store.lastId, 0);
});

test('K007: a cancelled boost failure cannot start a default-model fallback', async (t) => {
  const { a, store, run, cancel } = cancellationRoom(t);
  const later = Promise.withResolvers();
  const pending = run(reply({ boost: 'think' }), later.promise);
  await flushTurn();
  assert.equal(a.calls, 2);
  cancel('rejoin');
  const before = store.lastId;
  later.resolve(failed);
  await pending;
  assert.equal(a.calls, 2);
  assert.equal(store.lastId, before);
  assert.equal(a.offlineUntil, 0);
});

for (const result of ['success', 'failure']) {
  test(`K007: late world shot ${result} after restart cannot save, post or ask again`, async (t) => {
    const { ctx, a, store, run, cancel } = cancellationRoom(t);
    const shot = Promise.withResolvers();
    let started = false;
    ctx.shootWorld = () => { started = true; return shot.promise; };
    const pending = run(reply({ world_shot: true }));
    await flushTurn();
    assert.ok(started);
    cancel('restart');
    if (result === 'success') shot.resolve(Buffer.alloc(12));
    else shot.reject(new Error('failed'));
    await pending;
    assert.deepEqual([a.calls, store.lastId, store.listFiles().length, a.busy], [1, 0, 0, false]);
  });
}

test('K007: a cancelled queued shot never starts a browser', async (t) => {
  const { ctx, store, run, cancel } = cancellationRoom(t);
  const src = fs.readFileSync(new URL('../lib/worldshot.mjs', import.meta.url), 'utf8');
  const ahead = Promise.withResolvers();
  let starts = 0;
  ctx.shootWorld = runInNewContext(src.slice(src.indexOf('let queue =')).replace('export function', 'function') +
    '\nqueue = ahead; shootWorld', { ahead: ahead.promise, findBrowser() { starts++; return null; }, tx: () => ({}) });
  const pending = run(reply({ world_shot: true }));
  await flushTurn();
  cancel('rejoin');
  const before = store.lastId;
  ahead.resolve();
  await pending;
  assert.equal(starts, 0);
  assert.equal(store.lastId, before);
});

// [fork] K006: the image outlives its chat turn and even the next turn.
test('K006: kicking a member aborts its image API and discards a late success after rejoin', async (t) => {
  const { a, store, run, cancel } = cancellationRoom(t, 'gpt');
  const response = Promise.withResolvers();
  let signal;
  t.mock.method(globalThis, 'fetch', (url, init) => { signal = init.signal; return response.promise; });
  await run(reply({ image: { prompt: 'draw', save_as: 'stickers/new.png' } }));
  assert.ok(signal && a.imageBusy && !a.busy);
  await run(reply({ action: 'pass' }));
  cancel('rejoin');
  const before = store.lastId;
  response.resolve(Response.json({ data: [{ b64_json: PNG.toString('base64') }] }));
  await flushTurn();
  assert.deepEqual([signal.aborted, store.lastId, store.listFiles().length, a.imageBusy], [true, before, 0, false]);
});

test('K006: a late image rejection after restart is silent and releases the drawing slot', async (t) => {
  const { ctx, a, store, run, cancel } = cancellationRoom(t);
  const image = Promise.withResolvers();
  ctx.adapters.image = () => image.promise;
  await run(reply({ image: 'draw' }));
  assert.ok(a.imageBusy);
  cancel('restart');
  await run(reply({ action: 'pass' }));
  const before = store.lastId;
  image.reject(new Error('cancelled'));
  await flushTurn();
  assert.equal(a.imageBusy, false);
  assert.equal(store.lastId, before);
});

// [fork] K008: no real credentials, subprocess or HTTP request.
for (const [kind, call] of [['chat', geminiChat], ['image', geminiImage]]) {
  test(`K008: cancelling Vertex ${kind} during authentication prevents sending`, async (t) => {
    let sent = 0;
    t.mock.method(globalThis, 'fetch', async () => { sent++; return new Response('', { status: 503 }); });
    const auth = Promise.withResolvers();
    const vertex = { project: 'offline', getToken: () => auth.promise };
    const pending = withApiTag('gemini', () => call({ vertex, model: 'test', prompt: 'hello' }));
    if (kind === 'chat') abortApi('gemini');
    else abortApi();
    auth.resolve('offline');
    const result = await pending;
    assert.equal(sent, 0);
    assert.equal(result.cancelled, true);
  });
}

// [fork] K006: cover both a late API body and an already-running image CLI.
test('K006: a cancelled image response cannot write the generator output', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-output-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const body = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, text: () => body.promise }));
  const pending = withApiTag('gemini', () => geminiImage({ key: 'offline', prompt: 'draw', outDir }));
  await flushTurn();
  abortApi('gemini');
  const data = PNG.toString('base64'); // [fork] N46: a valid picture, so only the cancellation can stop it
  body.resolve(JSON.stringify({ steps: [{ type: 'model_output', content: [{ type: 'image', data }] }] }));
  const result = await pending;
  assert.deepEqual(fs.readdirSync(outDir), []);
  assert.deepEqual([result.ok, result.detail], [false, 'cancelled']);
});

test('K006: kicking a member stops only its image CLI', async (t) => {
  const { ctx, run, cancel } = cancellationRoom(t, 'gpt');
  const src = fs.readFileSync(new URL('../lib/agents.mjs', import.meta.url), 'utf8');
  const code = src.slice(src.indexOf('export const running ='), src.indexOf('const IMAGE_MIME'));
  const killed = [];
  const children = [];
  const cli = runInNewContext(code.replaceAll('export ', '') + '\n({ run, killAll })', {
    currentApiTag, Buffer, process: { env: {} }, spawnOpts: {}, setTimeout() {}, clearTimeout() {},
    spawn() {
      const child = Object.assign(new EventEmitter(), { pid: children.length + 1, end() {} });
      child.stdin = child.stdout = child.stderr = child;
      children.push(child);
      return child;
    },
    killTree(pid) { killed.push(pid); },
  });
  ctx.killAll = cli.killAll;
  ctx.adapters.image = () => cli.run('offline', []);
  const other = withApiTag('grok', () => cli.run('offline', []));
  await run(reply({ image: 'draw' }));
  cancel('rejoin');
  for (const child of children) child.emit('close', 0);
  await other;
  await flushTurn();
  assert.deepEqual(killed, [2]);
});

// [fork] K001: only chat may survive a failed lookup or an unusable second reply.
import { searchHistory } from '../lib/history-search.mjs';

for (const [field, value, failure = 'malformed reply'] of [
  ['open', 'missing.md', 'missing file'],
  ['open', 'keep.md', 'failed call'],
  ['open', 'keep.md', 'thrown call'],
  ['open', 'keep.md'],
  ['world_look', { y: 1 }],
  ['world_shot', true, 'camera error'],
  ['world_shot', true],
  ['history_search', 'earlier'],
  ['fetch', 'https://example.invalid/'],
  ['fetch', 'https://example.invalid/', 'web search off'],
]) {
  test(`K001: ${field} with ${failure} keeps chat but discards all first-reply actions`, async (t) => {
    const { ctx, store, world, a, run } = cancellationRoom(t);
    ctx.setTimeout = (fn) => fn();
    ctx.cfg.webSearch = failure !== 'web search off';
    ctx.searchHistory = searchHistory;
    ctx.openLink = async (rel) => ({ rel, text: 'offline' });
    ctx.shootWorld = async () => {
      if (failure === 'camera error') throw new Error('offline');
      return Buffer.alloc(1);
    };
    let images = 0;
    ctx.adapters.image = async () => { images++; return failed; };
    const msg = store.addMessage({ from: 'user', text: 'hello' });
    fs.writeFileSync(store.abs('keep.md'), 'keep');
    world.begin(a.id);
    world.apply({ at: [1, 1, 1], block: 'stone' }, a.id);
    world.commit();
    const later = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) + 'T12:00';
    const first = reply({
      [field]: value, messages: ['first'], reply_to: msg.id, show: 'keep.md',
      files: [{ op: 'delete', path: 'keep.md' }], react: { id: msg.id, emoji: '👍' }, note_add: 'bad',
      build_undo: true, build: [{ at: [2, 1, 3], block: 'brick' }], move: [3, 4],
      schedule: { at: later, text: 'later' }, image: 'draw',
    });
    const next = failure === 'thrown call' ? Promise.reject(new Error('offline'))
      : failure === 'failed call' ? failed : { ok: true, text: '{"action":' };
    await run(first, next);
    assert.equal(a.calls, ['missing file', 'camera error', 'web search off'].includes(failure) ? 1 : 2);
    assert.equal(a.lastError, '');
    const chat = store.messages.filter((m) => m.from === a.id && !m.attach?.shot);
    assert.deepEqual(chat.map((m) => [m.text, m.replyTo]), [['first', msg.id]]);
    assert.deepEqual({
      kept: fs.existsSync(store.abs('keep.md')), reactions: msg.reactions, note: store.readNote(a.id),
      blocks: [...world.blocks], position: world.avatars[a.id], reminders: ctx.reminders.list.length, images,
    }, { kept: true, reactions: {}, note: '', blocks: [['1,1,1', 'stone']], position: { x: 6, z: 6 }, reminders: 0, images: 0 });
  });
}

test('K001: a nested lookup drops its own actions and a valid follow-up alone takes effect', async (t) => {
  const { ctx, a, store, run } = cancellationRoom(t);
  ctx.setTimeout = (fn) => fn();
  const first = reply({ world_look: {}, messages: ['first'], note_add: 'bad' });
  await run(first, Promise.reject(new Error('offline')));
  assert.equal(a.lastError, 'offline');
  await run(first, reply({ action: 'pass' }));
  await run(first, reply({ open: 'missing.md', messages: 'second', note_add: 'bad' }));
  await run(first, reply({ messages: ['final'], note_add: 'ok' }));
  assert.deepEqual(store.messages.filter((m) => m.from === a.id).map((m) => m.text), ['second', 'final']);
  assert.equal(store.readNote(a.id).trim(), 'ok');
});

// [fork] K066: scalar coordinates must not turn into 0 or 1 by implicit conversion.
const badCoords = [null, '', '  ', false, true, [], [1]];

test('K066: bad points and box endpoints cannot erase blocks or signs or create undo entries', (t) => {
  const world = tempWorld(t);
  world.begin('gpt');
  world.apply([
    { op: 'fill', from: ['0', '1', '5'], to: ['1', '1', '5'], block: 'stone' },
    { op: 'sign', at: [0, 1, 5], text: 'zero' }, { op: 'sign', at: [1, 1, 5], text: 'one' },
  ], 'gpt');
  world.commit();
  world.begin('gpt');
  const ops = badCoords.flatMap((x) => [
    { op: 'remove', at: [x, 1, 5] },
    { op: 'sign', at: { x, y: 1, z: 5 }, text: 'bad' },
    { op: 'remove', from: [x, 1, 5], to: [1, 1, 5] },
    { op: 'fill', from: [0, 1, 5], to: [x, 1, 5], block: 'brick' },
  ]);
  const r = world.apply(ops, 'gpt');
  assert.equal(r.notes.length, ops.length);
  assert.deepEqual(r.changes, []);
  assert.equal(r.signs, 0);
  assert.equal(world.commit(), null);
  assert.deepEqual([...world.blocks], [['0,1,5', 'stone'], ['1,1,5', 'stone']]);
  assert.deepEqual(Object.values(world.signs).map((s) => s.text), ['zero', 'one']);
  assert.equal(world.undo('gpt').changes.length, 2);
});

test('K066: undo skips empty coordinate components in history while restoring valid cells', (t) => {
  const world = tempWorld(t);
  world.history.add({ by: 'gpt', items: [
    ['b', ',1,5', 'brick', null], ['s', '1,1, ', { text: 'bad' }, null], ['b', '12,1,5', 'stone', null],
  ] });
  assert.deepEqual(world.undo('gpt').changes, [[12, 1, 5, 'stone']]);
  assert.deepEqual([...world.blocks], [['12,1,5', 'stone']]);
  assert.deepEqual(world.signs, {});
});

test('K066: look rejects invalid explicit coordinates but accepts numeric strings and omitted bounds', (t) => {
  const world = tempWorld(t);
  assert.equal(world.look({ x1: '12', y: '1' }), world.look({ x1: 12, y: 1 }));
  for (const field of ['x1', 'x2', 'z1', 'z2', 'y']) {
    for (const value of badCoords) assert.doesNotMatch(world.look({ [field]: value }), /x→/, field);
  }
});

test('K066: invalid move coordinates leave the avatar where numeric strings placed it', (t) => {
  const world = tempWorld(t);
  assert.equal(world.move('gpt', ['12', '5']), true);
  for (const x of badCoords) assert.equal(world.move('gpt', { x, z: 5 }), false);
  assert.deepEqual(world.avatars.gpt, { x: 12, z: 5 });
});

// [fork] K064: isolate real spawn failures so an unhandled child error cannot kill the test runner.
import { spawnSync } from 'node:child_process';

for (const failure of ['non-executable file', 'early exit']) {
  test(`K064: ${failure} rejects the shot and leaves Node alive`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-shot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'browser.exe');
    fs.writeFileSync(file, '', { mode: 0o600 });
    // Node exits immediately on Chrome's unsupported command-line flags.
    const bin = failure === 'early exit' ? process.execPath : file;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { findBrowser, shootWorld } from './lib/worldshot.mjs';
      assert.equal(findBrowser(), process.env.CHROME_PATH);
      await assert.rejects(shootWorld(process.argv[1], 0));
    `, dir], { cwd: new URL('../', import.meta.url), env: { CHROME_PATH: bin }, encoding: 'utf8', timeout: 4000, windowsHide: true });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
    assert.equal(result.status, 0, result.stderr);
  });
}

// [fork] K065: drop a pending DevTools request in a real turn, then complete the queued shot.
for (const event of ['exit', 'close', 'error', 'timeout']) {
  test(`K065: ${event} during Runtime.evaluate releases the turn and camera queue`, async (t) => {
    const { ctx, a, run, store } = cancellationRoom(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const src = fs.readFileSync(new URL('../lib/worldshot.mjs', import.meta.url), 'utf8');
    let child, waiting;
    ctx.shootWorld = runInNewContext(src.slice(src.indexOf('let queue =')).replace('export function', 'function') +
      '\nshootWorld', {
      path, URLSearchParams, Buffer, AbortController, setTimeout, clearTimeout, sleep: async () => {},
      fs: { ...fs, readFileSync: () => '1234' }, tx: () => ({ devtools: 'disconnected' }),
      findBrowser: () => 'fake', spawnOpts: {},
      spawn() { return child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null }); },
      killTree() { child.emit('exit', 0); },
      fetch: async () => ({ json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://fake' }] }),
      WebSocket: class {
        constructor() { queueMicrotask(() => this.onopen()); }
        send(text) {
          const { id, method } = JSON.parse(text);
          if (method === 'Runtime.evaluate' && !waiting) { waiting = this; return; }
          const result = method === 'Page.captureScreenshot' ? { data: 'cG5n' } : { result: { value: true } };
          this.onmessage({ data: JSON.stringify({ id, result }) });
        }
        close() {}
      },
    });
    const turn = run(reply({ world_shot: true }));
    await flushTurn();
    assert.ok(waiting && a.busy);
    const next = ctx.shootWorld(ctx.HOME_DIR, 0);
    if (event === 'timeout') t.mock.timers.tick(46000);
    else if (event === 'exit') { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM'); }
    else waiting[`on${event}`]?.();
    await flushTurn();
    assert.equal(a.busy, false);
    await turn;
    assert.deepEqual(store.after(0).map((m) => m.kind), ['error']);
    assert.equal(a.calls, 1);
    assert.deepEqual(await next, Buffer.from('png'));
  });
}

// [fork] K043/K071: reload real writer output alongside damaged records.
function storageHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-storage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data'));
  return dir;
}

test('K043: damaged lines leave messages, reactions, descriptions and the next ID intact', (t) => {
  const dir = storageHome(t);
  const store = new Store(dir);
  const photo = store.addMessage({ from: 'user', attach: { path: 'p.png', upload: true } });
  store.applyReaction(photo.id, 'gpt', '👍');
  store.setAttachDesc(photo.id, 'photo');
  store.addMessage({ from: 'gpt', text: '', attach: { path: 'shot.png', shot: true } });
  const warnings = [];
  t.mock.method(console, 'warn', (s) => warnings.push(s));
  assert.deepEqual(new Store(dir).messages, store.messages);
  assert.deepEqual(warnings, []);

  fs.appendFileSync(store.msgFile, 'null\n[]\n42\n{}\n{"cut off"\n\n');
  fs.appendFileSync(store.msgFile, '{"kind":"react","target":1,"by":"gpt","emoji":"toString"}\n');
  store.addMessage({ from: 'system', kind: 'join', text: 'joined' });
  const raw = fs.readFileSync(store.msgFile, 'utf8');
  const loaded = new Store(dir);
  assert.equal(fs.readFileSync(store.msgFile, 'utf8'), raw);
  assert.deepEqual(loaded.messages, store.messages);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\b6\b/);
  assert.doesNotMatch(warnings[0], /cut off/);
  assert.equal(loaded.addMessage({ from: 'user', text: 'next' }).id, 4);
  assert.deepEqual(loaded.after(2).map((m) => m.id), [3, 4]);
});

test('K043: invalid IDs, missing message fields and malformed updates are skipped', (t) => {
  const dir = storageHome(t);
  const store = new Store(dir);
  const msg = store.addMessage({ from: 'user', text: 'hello' });
  const bad = [
    ...[undefined, null, '2', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((id) => ({ ...msg, id })),
    ...[{ from: undefined }, { from: 1 }, { ts: undefined }, { ts: 'now' }, { text: undefined },
      { text: {} }, { attach: { upload: true } }, { reactions: { x: {} } }].map((fields) => ({ ...msg, id: 90, ...fields })),
    { kind: 'react', target: 1, emoji: 'x' },
    { kind: 'desc', target: 1, text: [] },
  ];
  fs.appendFileSync(store.msgFile, bad.map((r) => JSON.stringify(r) + '\n').join(''));
  const warnings = [];
  t.mock.method(console, 'warn', (s) => warnings.push(s));
  const loaded = new Store(dir);
  assert.equal(loaded.lastId, 1);
  assert.deepEqual(loaded.after(0), [msg]);
  assert.equal(loaded.byId.size, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`\\b${bad.length}\\b`));
});

test('K071: reload current and older worlds but preserve a malformed world as broken', (t) => {
  const dir = storageHome(t);
  const world = new World(dir, ['gpt']);
  world.define({ name: 'moss', pixels: Array(8).fill('aaaaaaaa'), colors: { a: '#112233' } }, 'gpt');
  world.move('gpt', [2, 3]);
  world.apply([{ at: [2, 1, 3], block: 'moss', shape: 'slab' }, { op: 'sign', at: [2, 2, 3], text: 'hi' }], 'gpt');
  world.flush();
  const loaded = new World(dir, ['gpt']);
  assert.deepEqual(loaded.view(), world.view());
  assert.deepEqual(loaded.log, world.log);
  const saved = JSON.parse(fs.readFileSync(world.file, 'utf8'));
  fs.writeFileSync(world.file, JSON.stringify({ blocks: saved.blocks }));
  const older = new World(dir, ['gpt']);
  assert.equal(older.blocks.get('2,1,3'), 'moss/slab');
  assert.deepEqual([older.log, older.custom, older.signs, older.avatars.gpt], [[], {}, {}, { x: 6, z: 6 }]);

  t.mock.method(console, 'error', () => {});
  for (const [field, value] of [
    ['log', {}], ['log', [null]], ['log', [{ text: [] }]],
    ['blocks', []], ['blocks', { '1,1,1': {} }], ['blocks', { bad: 'stone' }],
    ['avatars', 'bad'], ['avatars', { gpt: { x: 0 } }],
    ['custom', null], ['custom', { moss: { pixels: {}, colors: {} } }], ['custom', { moss: { pixels: [], colors: [] } }],
    ['signs', false], ['signs', { '2,2,3': null }], ['signs', { '2,2,3': { text: 5 } }],
  ]) {
    const home = storageHome(t);
    const data = path.join(home, 'data');
    const raw = JSON.stringify({ ...saved, [field]: value });
    fs.writeFileSync(path.join(data, 'world.json'), raw);
    const fresh = new World(home, ['gpt']);
    const kept = fs.readdirSync(data).filter((f) => f.startsWith('world.broken-'));
    assert.equal(kept.length, 1, field);
    assert.equal(fs.readFileSync(path.join(data, kept[0]), 'utf8'), raw);
    assert.equal(fs.existsSync(fresh.file), false);
    assert.equal(fresh.blocks.size, 0);
    assert.doesNotThrow(() => fresh.summary('gpt', (id) => id));
    fresh.write();
  }
});

test('K043: a repeated or lower message ID is skipped so later messages stay reachable', (t) => {
  const dir = storageHome(t);
  const store = new Store(dir);
  const [m1, m2, m3] = ['a', 'b', 'c'].map((text) => store.addMessage({ from: 'user', text }));
  fs.appendFileSync(store.msgFile, JSON.stringify({ ...m2, text: 'dup' }) + '\n' + JSON.stringify({ ...m1, text: 'old' }) + '\n');
  t.mock.method(console, 'warn', () => {});
  const loaded = new Store(dir);
  assert.deepEqual(loaded.after(2).map((m) => m.text), ['c']);
  assert.equal(loaded.byId.get(2).text, 'b');
  assert.equal(loaded.lastId, m3.id);
});

test('K043: a read position past the last valid message is pulled back on load', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-seen-'));
  const first = new Store(dir);
  first.addMessage({ from: 'gpt', text: 'earlier' });
  first.state.seen = { gemini: 50 };
  first.saveState();
  const r = turnRoom(t, async () => ({ ok: true, text: 'answer' }), ['gemini'], { dir, now: Date.now() });
  t.after(() => { r.world.flush(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(r.a.seen, r.store.lastId);
  await r.start();
  assert.equal(r.a.calls, 1);
});

// [fork] N41: pictures count against the workspace limit before anything is spent on them.
test('N41: a full workspace refuses drawings and world shots before and after they are made', async (t) => {
  const { ctx, a, store, run } = cancellationRoom(t);
  let drawn = 0, shots = 0;
  const image = path.join(store.dataDir, 'out.png');
  fs.writeFileSync(image, 'png');
  ctx.adapters.image = async () => { drawn++; fill(300); return { ok: true, file: image }; };
  ctx.shootWorld = async () => { shots++; fill(300); return Buffer.from('png'); };
  const fill = (n) => { for (let i = store.listFiles().length; i < n; i++) fs.writeFileSync(store.abs(`${i}.md`), ''); };
  for (const [before, made] of [[299, 1], [300, 1]]) {
    fill(before);
    await run(reply({ image: 'draw' }));
    await flushTurn();
    assert.deepEqual([drawn, store.listFiles().length, a.imageBusy], [made, 300, false]);
    assert.deepEqual([store.lastMessage().kind, /한도/.test(store.lastMessage().text)], ['error', true]);
  }
  fs.rmSync(store.abs('299.md'));
  for (const made of [1, 1]) {
    await run(reply({ world_shot: {} }));
    assert.deepEqual([shots, store.listFiles().length, store.lastMessage().kind], [made, 300, 'error']);
  }
  fs.rmSync(store.abs('1.md'));
  ctx.adapters.image = async () => ({ ok: true, file: image });
  await run(reply({ image: 'draw' }));
  await flushTurn();
  assert.ok(store.lastMessage().attach?.path);
});

test('a world shot asked for with every option off is still taken and holds back other work', async (t) => {
  const { ctx, store, run } = cancellationRoom(t);
  let shots = 0;
  ctx.shootWorld = async () => { shots++; return Buffer.from('png'); };
  fs.writeFileSync(store.abs('keep.md'), 'keep');
  await run(reply({ world_shot: { night: false }, files: [{ op: 'delete', path: 'keep.md' }] }));
  assert.deepEqual([shots, fs.existsSync(store.abs('keep.md'))], [1, true]);
});

test('a fallback that only cancels a reminder is handled, not rejected as boost-only', async (t) => {
  const { ctx, store, a, run } = cancellationRoom(t);
  const at = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) + 'T12:00';
  const { id } = ctx.reminders.add('gemini', { at, text: 'later' });
  ctx.cfg.userName = 'Host';
  store.addMessage({ from: 'user', text: '@Gemini think hard' });
  await run(failed, reply({ boost: 'again', schedule_cancel: id }));
  assert.deepEqual([ctx.reminders.list.length, a.lastError, a.calls], [0, '', 2]);
});

test('a workspace already past the file limit does not pay for another drawing', async (t) => {
  const { ctx, store, a, run } = cancellationRoom(t);
  let drawn = 0;
  ctx.adapters.image = async () => { drawn++; return failed; };
  for (let i = 0; i < 301; i++) fs.writeFileSync(store.abs(`${i}.md`), '');
  await run(reply({ image: 'draw' }));
  await flushTurn();
  assert.deepEqual([drawn, a.imageBusy, store.lastMessage().kind], [0, false, 'error']);
});

test('a member still waiting for its answer is not called again for the same message', async (t) => {
  let answer;
  const { a, start, advance, store } = turnRoom(t, () => new Promise((r) => { answer = r; }));
  const request = await start();
  for (let i = 0; i < 5; i++) await advance(3000);
  assert.deepEqual([a.calls, a.busy, a.wakeAt], [1, true, null]);
  answer({ ok: true, text: 'answer' });
  await flushTurn();
  assert.deepEqual(store.after(request.id).map((m) => m.text), ['answer']);
});

test('removing a member aborts the chat request it is waiting for', { timeout: 5000 }, async (t) => {
  const { a, runTurn, member } = cancellationRoom(t, 'gpt');
  let signal;
  t.mock.method(globalThis, 'fetch', (url, init) => new Promise((_, reject) => {
    signal = init.signal;
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }));
  a.reason = 'urgent';
  const pending = runTurn(a);
  await flushTurn();
  assert.equal(signal.aborted, false);
  member({ id: 'gpt', enabled: false });
  assert.equal(signal.aborted, true);
  await pending;
});

test('a sticker is saved under stickers/ only, never over another picture', async (t) => {
  const { store, run } = cancellationRoom(t);
  fs.mkdirSync(store.abs('images'), { recursive: true });
  fs.writeFileSync(store.abs('images/source.png'), 'source');
  fs.writeFileSync(store.abs('images/owner.png'), 'owner');
  store.touchMeta('images/owner.png', 'user', true);
  await run(reply({ sticker_save: { from: 'images/source.png', to: 'images/owner.png' } }));
  assert.equal(fs.readFileSync(store.abs('images/owner.png'), 'utf8'), 'owner');
  assert.equal(store.meta['images/owner.png'].by, 'user');
  await run(reply({ sticker_save: { from: 'images/source.png', to: 'stickers/new.png' } }));
  assert.equal(fs.readFileSync(store.abs('stickers/new.png'), 'utf8'), 'source');
});

test('a lost message leaves a gap in the IDs, not the end of the history', (t) => {
  const dir = storageHome(t);
  const store = new Store(dir);
  for (const text of ['one', 'two', 'three', 'four']) store.addMessage({ from: 'user', text });
  const lines = fs.readFileSync(store.msgFile, 'utf8').split('\n');
  fs.writeFileSync(store.msgFile, lines.filter((l) => !l.includes('"two"')).join('\n'));
  const loaded = new Store(dir);
  assert.deepEqual([loaded.after(1).map((m) => m.id), loaded.lastId], [[3, 4], 4]);
  assert.equal(loaded.addMessage({ from: 'user', text: 'five' }).id, 5);
  assert.deepEqual(new Store(dir).messages.map((m) => m.id), [1, 3, 4, 5]);
});
