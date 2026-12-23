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

test('K060: reject non-integer and outside coordinates but keep numeric strings', (t) => {
  const world = tempWorld(t);
  const r = world.apply([
    { op: 'place', at: ['2', '1', '3'], block: 'stone' },
    { op: 'remove', at: [2, 1, '3.1'] },
    { op: 'sign', at: { x: 2.2, y: 1, z: 3 }, text: 'bad' },
    { op: 'fill', from: [4, 1, 3], to: [4, 1.2, 3], block: 'brick' },
    { op: 'place', at: [2 ** 53, 1, 3], block: 'brick' },
    { op: 'sign', at: [0, 0, 0], text: 'bad' },
  ], 'gpt');
  assert.deepEqual(r.changes, [[2, 1, 3, 'stone']]);
  assert.equal(r.signs, 0);
  assert.equal(r.notes.length, 5);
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

function turnRoom(t, chat, ids = ['gemini'], resume) {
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
    agents: Object.fromEntries(ids.map((id) => [id, { model: 'test' }])),
    speed: 'normal', boost: { mode: 'off' }, dev: {}, historyForPrompt: 20, maxInFlight: 3,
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

test('K011: timeout, empty and malformed replies share three retries despite intervening chat', async (t) => {
  const { a, start, send, advance, store } = turnRoom(t, async () => {
    if (a.calls === 1) throw new Error('timeout');
    return { ok: true, text: a.calls === 2 ? '' : '{"action":' };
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
