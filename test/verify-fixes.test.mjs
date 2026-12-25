// [fork] K027: Preserve code fences inside action JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAction } from '../lib/prompt.mjs';

test('K027: a fenced action preserves code fences inside messages', { timeout: 1000 }, () => {
  const action = { action: 'say', messages: ['```json\n{"text":"}"}\n```', 'inline ``` marker'] };
  assert.deepEqual(parseAction('```json\n' + JSON.stringify(action) + '\n```'), action);
});

test('K027: prose around an action leaves file content and edits intact', { timeout: 1000 }, () => {
  const action = { files: [
    { op: 'write', path: 'a.md', content: '```json\n{}\n```' },
    { op: 'edit', path: 'b.md', find: '```\nold\n```', replace: '```json\n[]\n```' },
  ] };
  assert.deepEqual(parseAction('Before\n' + JSON.stringify(action) + '\nAfter'), action);
});

test('K027: fenced prose keeps the existing pass and length checks', { timeout: 1000 }, () => {
  const limit = 'a'.repeat(4000);
  assert.equal(parseAction('```\npass\n```'), null);
  // [fork] split into bubbles of 2000, the most perform() posts in one
  assert.deepEqual(parseAction('```\n' + limit + '\n```'), { action: 'say', messages: [limit.slice(0, 2000), limit.slice(2000)], plain: true });
  assert.equal(parseAction('```\n' + limit + 'a\n```'), null);
});

// [fork] K121/K122: exercise the scheduler and turn history without starting the server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store } from '../lib/store.mjs';
import { Router } from '../lib/router.mjs';
import { devChainState } from '../lib/dev.mjs';
import { DEV, MEMBERS, mentions, atMentions, displayName, canGenerateImage } from '../lib/members.mjs';
import { buildBrief, buildTurn } from '../lib/prompt.mjs';
import { pick, getLang } from '../lib/i18n.mjs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const turnCode = server.slice(server.indexOf('const SPEEDS ='), server.indexOf('const MIME ='));

function noticeRoom(t, failFirst = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-notice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  let now = Date.now();
  const turns = [];
  const chat = async (id, brief, turn) => {
    turns.push(turn);
    if (failFirst && turns.length === 1) return { ok: false, text: '', detail: '503' };
    return { ok: true, text: 'answer' };
  };
  const noop = () => {};
  const { tick, post, startRoom, agents } = runInNewContext(turnCode + '\n({ tick, post, startRoom, agents })', {
    cfg: {
      agents: { gemini: { model: 'test' } }, speed: 'normal', maxInFlight: 1, historyForPrompt: 20,
      boost: { mode: 'off' }, dev: { enabled: true }, spark: { enabled: false },
    },
    store, AI_IDS: ['gemini'], avail: { gemini: true }, world: { summary: () => '', begin: noop, commit: noop }, reminders: { list: [] },
    Router, DEV, MEMBERS, mentions, atMentions, displayName, canGenerateImage, devChainState, devBridge: { notify: noop },
    buildBrief, buildTurn, parseAction, pick, getLang,
    Date: class extends Date { static now() { return now; } },
    setInterval: noop, clearTimeout: noop, setTimeout: (fn) => fn(),
    adapters: { chat, canSee: () => true, canReadPdf: () => false, maxPromptChars: () => 100000 },
    withApiTag: (id, fn) => fn(), formatUsageLog: () => '', pushUsageSoon: noop,
  }, { timeout: 1000 });
  startRoom();
  const advance = async (ms) => {
    now += ms;
    tick();
    await new Promise(setImmediate);
  };
  return { post, advance, turns, store, a: agents.gemini };
}

for (const [kind, by, from] of [['error', 'gemini', 'user'], ['dev', DEV.id, DEV.id], ['pause', undefined, 'user']]) { // [fork] N07: pause
  test(`K121/K122: system ${kind} waits for a message from ${from} and stays in history`, { timeout: 3000 }, async (t) => {
    const { post, advance, turns, a } = noticeRoom(t);
    post({ from: 'system', kind, by, text: 'notice-only' });
    await advance(0);
    assert.equal(a.wakeAt, null);
    await advance(12000);
    assert.equal(turns.length, 0);
    post({ from, text: 'chat-message' });
    await advance(0);
    await advance(12000);
    assert.equal(turns.length, 1);
    assert.match(turns[0], /notice-only/);
    assert.match(turns[0], /chat-message/);
    assert.deepEqual([a.lastError, a.fails], ['', 0]); // [fork] N09: the turn itself went through
  });
}

test('K121/K011: an error notice during back-off preserves the host retry', { timeout: 3000 }, async (t) => {
  const { post, advance, turns, store, a } = noticeRoom(t, true);
  const request = post({ from: 'user', text: 'host-request' });
  await advance(0);
  await advance(3000);
  assert.equal(store.state.turnRetries.gemini.counts[request.id], 1);
  post({ from: 'system', kind: 'error', by: 'gemini', text: 'image-failure' });
  await advance(19999);
  assert.equal(turns.length, 1);
  assert.ok(a.seen < request.id);
  await advance(1);
  assert.equal(turns.length, 2);
  assert.match(turns[1], /host-request/);
  assert.match(turns[1], /image-failure/);
  assert.equal(store.lastMessage().text, 'answer');
  assert.equal(store.state.turnRetries.gemini, null);
});

// [fork] K128: Dates and phone numbers must not trigger an arithmetic boost.
for (const [text, expected] of [
  ['2026-12-25에 시간 있어?', null],
  ['2026/12/25?', null],
  ['12-25-2026?', null],
  ['12/25/2026?', null],
  ['2026.12.25?', null],
  ['12.25.2026?', null],
  ['010-1234-5678 맞아?', null],
  ['12-24~12-26?', null],
  ['12-24 - 12-26?', null],
  ['2026-12-24 - 2026-12-26?', null],
  ['12/24-12/26 맞아?', null], // [fork] review follow-up
  ['90.50 - 20.25 + 3?', 'context'],
  ['80/40 - 20/10?', 'context'],
  ['1+2-3?', 'context'],
  ['12*3+4?', 'context'],
  ['100-20-5 계산해', 'context'],
  ['100-20-5?', 'context'],
  ['1000-20-5?', 'context'],
  ['3 - 2 - 1?', 'context'],
  ['20/5/2?', 'context'],
  ['1/2 - 3/4?', 'context'],
  ['12.5-2.5+7?', 'context'],
  ['2026-12-25에 1+2-3은?', 'context'],
]) {
  test(`K128: auto boost for "${text}" is ${expected}`, { timeout: 1000 }, () => {
    const router = new Router({ agents: { gemini: { boost: { model: 'test' } } } });
    const store = { byId: new Map(), after: () => [{ id: 1, from: 'user', text: `@Gemini ${text}` }] };
    assert.equal(router.decide('gemini', store, 0, 'auto')?.by ?? null, expected);
  });
}

// [fork] K018: exercise the owner send route and composer without a server or browser.
import * as roomI18n from '../lib/i18n.mjs';

const sendStart = server.indexOf("if (p === '/api/send')");
const sendRoute = server.slice(sendStart, server.indexOf("if (p === '/api/react')", sendStart));
const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const composer = app.slice(app.indexOf('async function send()'), app.indexOf("$('#send').onclick"));
const webI18n = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8').replace(/^export /gm, '');

function sendToRoom(body, more = {}) {
  const room = { running: true, lastUserAt: 0 };
  const writes = [];
  const save = (item) => { writes.push(item); return item; };
  const response = runInNewContext(`(() => { ${sendRoute} })()`, {
    p: '/api/send', body, room, Router, ...roomI18n, res: {},
    sendJson: (_, status, data) => ({ status, ...data }),
    store: { byId: new Map(), listFiles: () => [] }, post: save, saveUpload: save, saveDoc: save,
    broadcast() {}, describeUpload() {}, ...more,
  }, { timeout: 1000 });
  return { ...response, writes, room };
}

async function sendFromWeb(value, lang, pending) {
  const input = { value };
  const S = { pending, replyTo: 42, sending: false };
  const requests = [];
  const notices = [];
  await runInNewContext(`${webI18n}\n${composer}\nsend()`, {
    document: { documentElement: { lang } }, input, S, $: () => ({}),
    autosize() {}, closeMention() {}, clearReply() { S.replyTo = null; }, clearAttach() { S.pending = null; },
    api: (_, body) => { requests.push(body); return { running: true }; },
    toast: (message) => notices.push(message),
  }, { timeout: 1000 });
  return { input, S, requests, notices };
}

const fullMessage = 'a'.repeat(3998) + '😀';
const longDraft = `  b${fullMessage}\n`;

test('K018: overlong owner messages return 400 before saving text or attachments', { timeout: 3000 }, () => {
  for (const extra of [{}, { image: { data: 'photo' } }, { file: { data: 'doc' } }]) {
    const result = sendToRoom({ text: longDraft, ...extra });
    assert.equal(result.status, 400);
    assert.match(result.error, /\b4001\b/);
    assert.match(result.error, /\b4000\b/);
    assert.equal(result.writes.length, 0);
    assert.equal(result.room.lastUserAt, 0);
  }
});

test('K018: the composer keeps the draft, attachment and reply and shows the localized server notice', { timeout: 3000 }, async (t) => {
  const previous = getLang();
  t.after(() => roomI18n.setLang(previous));
  const pending = { name: 'photo.png', data: 'photo' };
  for (const [lang, script] of [['ko', /[가-힣]/], ['en', /[a-z]/i], ['ja', /[ぁ-ん]/]]) {
    roomI18n.setLang(lang);
    const { input, S, requests, notices } = await sendFromWeb(longDraft, lang, pending);
    assert.equal(requests.length, 0);
    assert.equal(input.value, longDraft);
    assert.equal(S.pending, pending);
    assert.equal(S.replyTo, 42);
    assert.deepEqual(notices, [sendToRoom({ text: longDraft }).error]);
    assert.match(notices[0], script);
  }
});

test('K018: both sides accept exactly 4000 UTF-16 units after trimming', { timeout: 3000 }, async () => {
  const text = ` \n${fullMessage}  `;
  const { requests, notices } = await sendFromWeb(text, 'en');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].text, fullMessage);
  assert.equal(notices.length, 0);
  const result = sendToRoom({ text });
  assert.equal(result.status, 200);
  assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0].text, fullMessage);
});

// [fork] K010: exercise the member toggle and silence breaker together.
function memberRoom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-member-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = server.indexOf("if (p === '/api/member')");
  const route = server.slice(start, server.indexOf('return sendJson(res, 404', start));
  const cancelled = [];
  const noop = () => {};
  return runInNewContext(turnCode + `
    function member(body) { const p = '/api/member', res = {}; ${route} }
    ({ member, agents, room, spark, maybeSpark, store, cancelled })`, {
    cfg: {
      agents: { gemini: { model: 'test' }, gpt: { model: 'test' } }, boost: { mode: 'off' },
      spark: { afterSec: [1, 1], backoff: 1, maxWaitSec: 1 },
    },
    store: new Store(dir), AI_IDS: ['gemini', 'gpt'], avail: { gemini: true, gpt: true },
    Router, MEMBERS, displayName, canGenerateImage, pick, devBridge: { notify: noop },
    setInterval: noop, sendJson: noop, cancelled,
    killAll: (id) => cancelled.push(['kill', id]), abortApi: (id) => cancelled.push(['abort', id]),
  }, { timeout: 1000 });
}

test('K010: a departing spark pick releases the next turn to the remaining member', { timeout: 3000 }, (t) => {
  const { member, agents, spark, maybeSpark } = memberRoom(t);
  spark.who = 'gemini';
  Object.assign(agents.gemini, { wakeAt: 1000, reason: 'spark', idleAt: 2000 });
  member({ id: 'gemini', enabled: false });
  assert.equal(spark.who, null);
  maybeSpark(3000);
  assert.equal(spark.who, 'gpt');
  assert.equal(agents.gpt.reason, 'spark');
});

test('K010: leaving clears only that member’s schedule and rejoining starts fresh', { timeout: 3000 }, (t) => {
  const { member, agents, room, spark, store, cancelled } = memberRoom(t);
  const a = agents.gpt;
  Object.assign(a, { wakeAt: 5000, reason: 'urgent', idleAt: 6000, fails: 1, offlineUntil: 4000 });
  spark.who = 'gemini';
  agents.gemini.wakeAt = 1000;
  member({ id: 'gpt', enabled: false });
  assert.deepEqual([a.wakeAt, a.reason, a.idleAt], [null, null, null]);
  assert.equal(spark.who, 'gemini');
  assert.equal(agents.gemini.wakeAt, 1000);
  assert.deepEqual(cancelled, [['kill', 'gpt'], ['abort', 'gpt']]);
  const lastId = store.lastId;
  member({ id: 'gpt', enabled: true });
  assert.equal(room.enabled.gpt, true);
  assert.deepEqual([a.seen, a.fails, a.offlineUntil], [lastId, 0, 0]);
});

// [fork] K005: isolate unhandled stream errors and use an in-memory HTTP socket.
import { spawnSync } from 'node:child_process';

function checkStaticStream(scenario) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { ServerResponse } from 'node:http';
    import { PassThrough } from 'node:stream';
    import { sendValidated } from './lib/static-cache.mjs';

    const file = new PassThrough();
    const socket = new PassThrough();
    const res = new ServerResponse({ method: 'GET' });
    res.assignSocket(socket);
    sendValidated({ headers: {} }, res, {
      etag: 'W/"file"', type: 'image/png', size: 4, body: () => file,
    });
    ${scenario}
  `], { cwd: new URL('../', import.meta.url), env: {}, encoding: 'utf8', timeout: 4000, windowsHide: true });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  assert.equal(result.status, 0, result.stderr);
}

test('K005: a file open error returns 500 without the file length', () => {
  checkStaticStream(`
    file.destroy(new Error('open failed'));
    await once(res, 'finish');
    assert.equal(res.statusCode, 500);
    assert.doesNotMatch(socket.read().toString(), /content-length: 4/i);
  `);
});

test('K005: a read error after partial output closes the socket', () => {
  checkStaticStream(`
    const sent = once(socket, 'readable');
    file.write('ab');
    await sent;
    assert.equal(res.statusCode, 200);
    file.destroy(new Error('read failed'));
    await once(res, 'close');
    assert.equal(socket.destroyed, true);
    assert.equal(res.writableEnded, false);
  `);
});

test('K005: disconnecting before the first byte destroys the file stream', () => {
  checkStaticStream(`
    socket.destroy();
    await once(res, 'close');
    assert.equal(file.destroyed, true);
  `);
});

// [fork] K120: diagnostic failures must not interrupt turn recovery or mask storage errors.
test('K120: log failures warn once without private details and allow turn retries', { timeout: 3000 }, async (t) => {
  const { store, post, advance, a } = noticeRoom(t, true);
  const other = new Store(store.root);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => {
    warnings.push(args);
    throw new Error('console unavailable');
  });
  fs.rmdirSync(store.logDir);
  assert.doesNotThrow(() => other.log('private-member', 'private-diagnostic'));
  post({ from: 'user', text: 'private-request' });
  await advance(0);
  await advance(3000);
  assert.equal(a.busy, false);
  assert.equal(a.lastError, '503');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].length, 1);
  assert.match(warnings[0][0], /\S/);
  assert.doesNotMatch(warnings[0][0], /private-|verify-notice-|503/);

  fs.mkdirSync(store.logDir);
  await advance(20000);
  assert.equal(store.lastMessage().text, 'answer');
  assert.ok(fs.statSync(path.join(store.logDir, 'gemini.log')).size > 0);
});

test('K120: message, reaction, description and state write failures still throw', { timeout: 3000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-storage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const { id } = store.addMessage({ from: 'user', attach: { path: 'photo.png' } });
  fs.renameSync(store.dataDir, path.join(dir, 'moved'));
  assert.throws(() => store.addMessage({ from: 'user', text: 'message' }));
  assert.throws(() => store.applyReaction(id, 'gpt', '👍'));
  assert.throws(() => store.setAttachDesc(id, 'photo'));
  assert.throws(() => store.saveState());
});

// [fork] K082: control shrink/read completion order in the real picker and composer.
const attachmentCode = [
  app.slice(app.indexOf('const S ='), app.indexOf("const app = $('#app')")),
  app.slice(app.indexOf('const UPLOAD_MAX'), app.indexOf('const readAsDataUrl')),
  app.slice(app.indexOf('async function pickImage'), app.indexOf("$('#attachBtn').onclick")),
].join('\n');
const photo = { name: 'old.png', type: 'image/png', size: 50, data: 'old' };
const largePhoto = { name: 'large.jpg', type: 'image/jpeg', size: 3 * 1024 * 1024 };
const doc = { name: 'new.pdf', type: 'application/pdf', size: 80, data: 'new' };

function attachmentComposer(lang = 'en') {
  const input = { value: 'draft', focus() {} };
  const chip = { append() {} };
  const requests = [], notices = [], revoked = [];
  const ctx = {
    document: { documentElement: { lang } }, input, $: (id) => id === '#attachChip' ? chip : {},
    extOf: (name) => name.split('.').pop().toLowerCase(), esc: String, size: String, ICON: {},
    el: () => ({ setAttribute() {} }), autosize() {}, closeMention() {}, clearReply() {},
    URL: { createObjectURL: () => 'blob:preview', revokeObjectURL: (url) => revoked.push(url) },
    shrinkImage: async (file) => file.shrink, readAsDataUrl: async (blob) => blob.data,
    api: (_, body) => { requests.push(body); return { running: true }; },
    toast: (message) => notices.push(message),
  };
  const S = runInNewContext(`${webI18n}\n${attachmentCode}\n${composer}\nS`, ctx, { timeout: 1000 });
  return Object.assign(ctx, { S, chip, requests, notices, revoked });
}

test('K082: shrinking replaces the old preview immediately and blocks Send until ready', { timeout: 3000 }, async () => {
  const c = attachmentComposer();
  await c.pickImage(photo);
  const shrink = Promise.withResolvers();
  const picking = c.pickImage({ ...largePhoto, shrink: shrink.promise });
  assert.equal(c.S.pending, null);
  assert.equal(c.chip.hidden, true);
  assert.deepEqual(c.revoked, ['blob:preview']);
  await c.send();
  assert.equal(c.requests.length, 0);
  assert.equal(c.notices.length, 1);
  shrink.resolve({ size: 100, data: 'compressed' });
  await picking;
  await c.send();
  assert.equal(c.requests.length, 1);
  assert.equal(c.requests[0].text, 'draft');
  assert.equal(c.requests[0].image.data, 'compressed');
});

test('K082: a document read blocks text-only sends with a localized notice', { timeout: 3000 }, async () => {
  for (const [lang, script] of [['ko', /[가-힣]/], ['en', /[a-z]/i], ['ja', /[ぁ-ん]/]]) {
    const c = attachmentComposer(lang);
    const read = Promise.withResolvers();
    const picking = c.pickImage({ ...doc, data: read.promise });
    await c.send();
    assert.equal(c.requests.length, 0);
    assert.equal(c.input.value, 'draft');
    assert.equal(c.notices.length, 1);
    assert.match(c.notices[0], script);
    read.resolve('document');
    await picking;
    await c.send();
    assert.equal(c.requests.length, 1);
    assert.equal(c.requests[0].file.data, 'document');
  }
});

test('K082: a late document read cannot overwrite a newer document', { timeout: 3000 }, async () => {
  const c = attachmentComposer();
  const read = Promise.withResolvers();
  const first = c.pickImage({ ...doc, name: 'first.pdf', data: read.promise });
  await c.pickImage(doc);
  read.resolve('first');
  await first;
  await c.send();
  assert.equal(c.requests[0].file.data, 'new');
});

test('K082: a stale image read cannot unblock Send during the latest read', { timeout: 3000 }, async () => {
  const c = attachmentComposer();
  const first = c.pickImage(photo);
  const read = Promise.withResolvers();
  const last = c.pickImage({ ...doc, data: read.promise });
  await first;
  await c.send();
  assert.equal(c.requests.length, 0);
  assert.equal(c.S.pending, null);
  read.resolve('last');
  await last;
  assert.equal(c.S.pending.data, 'last');
});

test('K082: superseded shrinks cannot replace the preview or show an error', { timeout: 3000 }, async () => {
  for (const result of [photo, null]) {
    const c = attachmentComposer();
    const shrink = Promise.withResolvers();
    const first = c.pickImage({ ...largePhoto, shrink: shrink.promise });
    await c.pickImage(photo);
    shrink.resolve(result);
    await first;
    assert.equal(c.S.pending.name, photo.name);
    assert.deepEqual(c.revoked, []);
    assert.deepEqual(c.notices, []);
  }
});

test('K082: rejected picks preserve both ready and in-progress attachments', { timeout: 3000 }, async () => {
  const c = attachmentComposer();
  await c.pickImage(photo);
  const pending = c.S.pending;
  const invalid = { name: 'bad.txt', type: 'text/plain' };
  for (const file of [invalid, { ...largePhoto, type: 'image/gif' }, { ...doc, size: 11 * 1024 * 1024 }]) {
    await c.pickImage(file);
    assert.equal(c.S.pending, pending);
  }
  assert.deepEqual(c.revoked, []);
  const read = Promise.withResolvers();
  const picking = c.pickImage({ ...doc, data: read.promise });
  await c.pickImage(invalid);
  read.resolve('accepted');
  await picking;
  assert.equal(c.S.pending.data, 'accepted');
});

test('K082: failed preparation releases Send without restoring the previous file', { timeout: 3000 }, async () => {
  for (const file of [largePhoto, doc]) {
    const c = attachmentComposer();
    await c.pickImage(photo);
    await c.pickImage(file === doc ? { ...doc, data: Promise.reject(new Error('read failed')) } : { ...largePhoto, shrink: null });
    assert.equal(c.notices.length, 1);
    await c.send();
    assert.equal(c.requests.length, 1);
    assert.equal(c.requests[0].text, 'draft');
    assert.equal(c.requests[0].image, undefined);
    assert.equal(c.requests[0].file, undefined);
  }
});

test('K082: an earlier send cannot clear a newly dropped attachment', { timeout: 3000 }, async () => {
  const c = attachmentComposer();
  await c.pickImage(photo);
  const response = Promise.withResolvers();
  c.api = () => response.promise;
  const sending = c.send();
  await c.pickImage(doc);
  response.resolve({ running: true });
  await sending;
  assert.equal(c.S.pending?.data, 'new');
});

// [fork] K109: stored ZIP entries for the Office reader, which does not check CRCs.
import { officeText, openOffice } from '../lib/office.mjs';

function storedOfficeZip(files) {
  const body = [], directory = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const file = Buffer.from(name), data = Buffer.from(content);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    central.writeUInt32LE(0x02014b50);
    for (const [header, start] of [[local, 18], [central, 20]]) {
      header.writeUInt32LE(data.length, start);
      header.writeUInt32LE(data.length, start + 4);
      header.writeUInt16LE(file.length, start + 8);
    }
    central.writeUInt32LE(offset, 42);
    body.push(local, file, data);
    directory.push(central, file);
    offset += local.length + file.length + data.length;
  }
  const dir = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, dir, end]);
}

function pictureDocx(body) {
  return storedOfficeZip({
    '_rels/.rels': '<Relationship Id="root" Type="officeDocument" Target="word/document.xml"/>',
    'word/document.xml': `<w:document><w:body><w:p><w:t>Body</w:t></w:p>${body}</w:body></w:document>`,
    'word/_rels/document.xml.rels': `<Relationships>
      <Relationship Id="a" Type="image" Target="media/a.gif"/>
      <Relationship Id="b" Type="image" Target="media/b.gif"/>
      <Relationship Id="c" Type="image" Target="media/c.emf"/>
    </Relationships>`,
    'word/media/a.gif': 'GIF89a-A', 'word/media/b.gif': 'GIF89a-B', 'word/media/c.emf': 'EMF',
  });
}

test('K109: Word omits each nonzero srcRect only within its own picture fill', { timeout: 3000 }, () => {
  const fill = (id, rect) => `<pic:blipFill><a:blip r:embed="${id}"><a:extLst/></a:blip><a:srcRect ${rect}/></pic:blipFill>`;
  const file = pictureDocx([
    fill('a', 'l="123"'), fill('b', 'l="0" t="-0" r="0%" b="0"'),
    fill('a', 'l="0" t="-12"'), fill('a', "r = '1.5%'"), fill('a', 'b="1"'),
    '<a:srcRect l="20"/>',
  ].join(''));
  const { pics } = officeText(file, { withPictures: true });
  assert.deepEqual(pics.list.map((p) => p.data.toString()), ['GIF89a-B']);
  assert.equal(pics.cropped, 4);
  assert.equal(pics.more, 0);
});

test('K109: a cropped shape or background a:blipFill is left out too', { timeout: 3000 }, () => {
  const file = pictureDocx('<a:blipFill><a:blip r:embed="a"/><a:srcRect l="20000"/></a:blipFill><a:blipFill><a:blip r:embed="b"/></a:blipFill>');
  const { pics } = officeText(file, { withPictures: true });
  assert.deepEqual(pics.list.map((p) => p.data.toString()), ['GIF89a-B']);
  assert.equal(pics.cropped, 1);
});

test('K109: VML crop fractions and fixed-point values exclude originals except all-zero crops', { timeout: 3000 }, () => {
  const file = pictureDocx(`
    <v:imagedata r:id="a" cropleft="6554f"/>
    <v:imagedata r:id="a" croptop="-.125"/>
    <v:imagedata r:id="a" cropright="25%"/>
    <v:imagedata r:id="a" cropbottom="1"/>
    <v:imagedata r:id="b" cropleft="0f" croptop=".0" cropright="0%" cropbottom="0"/>`);
  const { pics } = officeText(file, { withPictures: true });
  assert.deepEqual(pics.list.map((p) => p.data.toString()), ['GIF89a-B']);
  assert.equal(pics.cropped, 4);
});

test('K109: PowerPoint sends a reused image once on its first uncropped slide', { timeout: 3000 }, () => {
  const rel = '<Relationship Id="pic" Type="image" Target="../media/shared.gif"/>';
  const cropped = '<p:blipFill><a:blip r:embed="pic"/><a:srcRect r="500"/></p:blipFill>';
  const whole = '<p:blipFill><a:blip r:embed="pic"/><a:srcRect/></p:blipFill>';
  const file = storedOfficeZip({
    '_rels/.rels': '<Relationship Id="root" Type="officeDocument" Target="ppt/presentation.xml"/>',
    'ppt/presentation.xml': '<p:presentation><p:sldId r:id="a"/><p:sldId r:id="b"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="a" Target="slides/a.xml"/><Relationship Id="b" Target="slides/b.xml"/></Relationships>',
    'ppt/slides/a.xml': `<p:sld>${cropped}</p:sld>`, 'ppt/slides/_rels/a.xml.rels': rel,
    'ppt/slides/b.xml': `<p:sld>${cropped}${whole}${whole}${cropped}</p:sld>`, 'ppt/slides/_rels/b.xml.rels': rel,
    'ppt/media/shared.gif': 'GIF89a-shared',
  });
  const { pics } = officeText(file, { withPictures: true });
  assert.deepEqual(pics.list.map((p) => p.slide), [2]);
  assert.equal(pics.cropped, 3);
  const first = officeText(file, { withPictures: true, only: 1 });
  assert.deepEqual(first.pics.list, []);
  assert.equal(first.pics.cropped, 1);
});

test('K109: members get a separate localized crop count alongside other omissions', { timeout: 3000 }, (t) => {
  const texts = runInNewContext(server.slice(server.indexOf('const T = {'), server.indexOf('const tx =')) + 'T', {}, { timeout: 1000 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-office-'));
  const previous = getLang();
  t.after(() => roomI18n.setLang(previous));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = `
    <pic:blipFill><a:blip r:embed="a"/><a:srcRect t="50"/></pic:blipFill>
    <v:imagedata r:id="b" cropleft="1f"/>`;
  const abs = path.join(dir, 'pictures.docx');
  for (const more of [false, true]) {
    const file = pictureDocx(body + (more ? '<a:blip r:embed="c"/>' : ''));
    fs.writeFileSync(abs, file);
    for (const [lang, note] of [['ko', /잘린 그림 2개/], ['en', /2 cropped pictures/i], ['ja', /トリミングされた画像2枚/]]) {
      roomI18n.setLang(lang);
      const opened = openOffice({ rel: 'pictures.docx', size: file.length }, abs, texts[lang], { canSee: true });
      if (opened.dir) t.after(() => fs.rmSync(opened.dir, { recursive: true, force: true }));
      assert.match(opened.text, note);
      assert.equal(opened.text.includes(texts[lang].officeMorePics(1)), more);
      assert.ok(opened.text.endsWith('\nBody'));
      assert.equal(opened.images, undefined);
    }
  }
});

// [fork] K028: run the real lookup, routing, prompt and posting code offline.
import { modelLabel } from '../lib/prompt.mjs';
import { searchHistory } from '../lib/history-search.mjs';

function boostRoom(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-boost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const calls = [], logs = [];
  store.log = (_, text) => logs.push(text);
  const noop = () => {};
  const adapters = { canSee: () => true, canReadPdf: () => false, maxPromptChars: () => 100000 };
  const { runTurn, startRoom, agents, router } = runInNewContext(turnCode + '\n({ runTurn, startRoom, agents, router })', {
    cfg: {
      agents: { gemini: { model: 'base', boost: { model: 'strong' } } },
      boost: { mode: 'auto', selfCooldownSec: 60 }, historyForPrompt: 1, speed: 'normal',
    },
    store, adapters, AI_IDS: ['gemini'], avail: { gemini: true }, reminders: { list: [] },
    world: { summary: () => '', begin: noop, commit: noop },
    Router, MEMBERS, displayName, canGenerateImage, pick, getLang, devBridge: { notify: noop },
    buildBrief, buildTurn, parseAction, modelLabel, searchHistory, openOffice,
    fs: { ...fs, rm: fs.rmSync }, // Make premature cleanup observable before the next call.
    setInterval: noop, clearTimeout: noop, setTimeout: (fn) => fn(),
    withApiTag: (_, fn) => fn(), formatUsageLog: () => '', pushUsageSoon: noop,
  }, { timeout: 1000 });
  startRoom();
  store.addMessage({ from: 'user', text: 'archive entry 731' });
  store.addMessage({ from: 'user', text: 'hello' });
  const a = agents.gemini;
  const run = async (...replies) => {
    adapters.chat = async (_, brief, turn, { boost, images }) => {
      calls.push({ boost, turn, images: [...images], data: [...images].map((file) => fs.readFileSync(file, 'utf8')) });
      const act = replies.shift();
      if (typeof act === 'function') return { ok: true, text: JSON.stringify(act()) }; // [fork] e.g. cancel mid-turn
      if (typeof act === 'string') return { ok: true, text: act }; // [fork] raw, possibly unreadable reply
      return act ? { ok: true, text: JSON.stringify(act) } : { ok: false, detail: 'offline failure' };
    };
    a.reason = 'urgent';
    await runTurn(a);
    assert.equal(a.lastError, '');
  };
  return { store, calls, logs, a, router, run };
}

test('K028: boost-only after open keeps the document and its temporary pictures through the answer', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  fs.writeFileSync(store.abs('doc.docx'), pictureDocx('<pic:blipFill><a:blip r:embed="a"/></pic:blipFill>'));
  await run({ open: 'doc.docx' }, { boost: 'inspect' }, { messages: ['result'] });
  assert.deepEqual(calls.map((c) => c.boost), [false, false, true]);
  assert.doesNotMatch(calls[0].turn, /Body/);
  for (const call of calls.slice(1)) {
    assert.match(call.turn, /Body/);
    assert.deepEqual(call.data, ['GIF89a-A']);
  }
  assert.deepEqual(calls[2].images, calls[1].images);
  assert.equal(fs.existsSync(path.dirname(calls[1].images[0])), false);
  assert.equal(store.lastMessage().text, 'result');
  assert.equal(store.lastMessage().model, 'strong');
});

test('K028: boost-only after history_search keeps the hit and cannot start another lookup or boost', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  await run({ history_search: 'archive' }, { boost: 'inspect' }, { messages: ['found'], history_search: 'again', boost: 'more' });
  assert.deepEqual(calls.map((c) => c.boost), [false, false, true]);
  assert.doesNotMatch(calls[0].turn, /archive entry 731/);
  for (const call of calls.slice(1)) assert.match(call.turn, /archive entry 731/);
  assert.equal(store.lastMessage().text, 'found');
  assert.equal(store.lastMessage().model, 'strong');
});

test('K028: a follow-up during cooldown logs the request and answers normally', { timeout: 3000 }, async (t) => {
  const { store, calls, logs, a, run } = boostRoom(t);
  a.lastSelfBoostAt = Date.now();
  await run({ history_search: 'archive' }, { boost: 'inspect', messages: ['ordinary'] });
  assert.deepEqual(calls.map((c) => c.boost), [false, false]);
  assert.equal(store.lastMessage().text, 'ordinary');
  assert.ok(logs.some((s) => s.includes('cooling down')));
});

test('K028: an already boosted turn ignores a follow-up boost request', { timeout: 3000 }, async (t) => {
  const { store, calls, router, run } = boostRoom(t);
  router.arm('gemini');
  await run({ history_search: 'archive' }, { boost: 'again', messages: ['done'] });
  assert.deepEqual(calls.map((c) => c.boost), [true, true]);
  assert.equal(store.lastMessage().text, 'done');
});

test('K028: deep after a lookup posts one lead-in and keeps the lookup on boost failure', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  await run({ history_search: 'archive' }, { deep: 'inspect', messages: ['wait', 'skip'] }, null, { messages: ['fallback'] });
  assert.deepEqual(calls.map((c) => c.boost), [false, false, true, false]);
  assert.match(calls[3].turn, /archive entry 731/);
  assert.deepEqual(store.messages.filter((m) => m.from === 'gemini').map((m) => m.text), ['wait', 'fallback']);
  assert.equal(store.lastMessage().model, 'base');
});

test('K028: an unreadable boosted reply keeps the follow-up chat without repeating the lead-in', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  await run({ history_search: 'archive' }, { boost: 'inspect', messages: ['wait', 'rest'], files: [{ op: 'write', path: 'x.md', content: 'x' }] }, '{"messages": [');
  assert.deepEqual(calls.map((c) => c.boost), [false, false, true]);
  assert.deepEqual(store.messages.filter((m) => m.from === 'gemini').map((m) => m.text), ['wait', 'rest']);
  assert.equal(fs.existsSync(store.abs('x.md')), false); // the follow-up's file work is not run
});

test('K028: cancelling during the follow-up stops the lead-in and the boosted call', { timeout: 3000 }, async (t) => {
  const { store, calls, a, run } = boostRoom(t);
  await run({ history_search: 'archive' }, () => { a.turn.cancel(); return { boost: 'inspect', messages: ['wait'] }; });
  assert.deepEqual(calls.map((c) => c.boost), [false, false]);
  assert.deepEqual(store.messages.filter((m) => m.from === 'gemini'), []);
});

test('K028: if both boosted and default calls fail after a lookup, the follow-up chat is kept', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  await run({ history_search: 'archive' }, { boost: 'inspect', messages: ['wait', 'rest'] }, null, null);
  assert.deepEqual(calls.map((c) => c.boost), [false, false, true, false]);
  assert.deepEqual(store.messages.filter((m) => m.from === 'gemini').map((m) => m.text), ['wait', 'rest']);
  assert.equal(store.lastMessage().model, 'base');
});

test('K028: a recovered chat after an unreadable boosted reply is labelled as the default model', { timeout: 3000 }, async (t) => {
  const { store, run } = boostRoom(t);
  await run({ history_search: 'archive' }, { boost: 'inspect', messages: ['wait', 'rest'] }, '{"messages": [');
  assert.equal(store.lastMessage().text, 'rest');
  assert.equal(store.lastMessage().model, 'base');
  assert.ok(!store.lastMessage().deep);
});

// [fork] N38: a refused attachment must not leave its /boost behind for the next message.
test('N38: /boost is armed and announced only after its attachment is accepted', { timeout: 3000 }, () => {
  const send = (body, refuse) => {
    const armed = [];
    const more = { MEMBERS, name: (id) => MEMBERS[id].name, boostMode: () => 'auto', hasBoost: () => true, router: { arm: (id) => armed.push(id) },
      tx: () => ({ boostArmed: (who) => `armed ${who}`, sep: ', ' }) };
    if (refuse) more.saveUpload = more.saveDoc = () => { throw new Error('refused'); };
    const { status, error, writes } = sendToRoom(body, more);
    return { status, error, armed, posts: writes.filter((w) => w?.from).map((w) => w.text) };
  };
  for (const file of [{ image: { data: 'x' } }, { file: { data: 'x' } }]) {
    assert.deepEqual(send({ text: '/boost @Gemini look', ...file }, true), { status: 400, error: 'refused', armed: [], posts: [] });
    assert.deepEqual(send({ text: '/boost @Gemini look', ...file }), { status: 200, error: undefined, armed: ['gemini'], posts: ['armed Gemini', '@Gemini look'] });
  }
  assert.deepEqual(send({ text: '/boost @Gemini look' }).posts, ['armed Gemini', '@Gemini look']);
  const alone = send({ text: '/boost @Gemini' });
  assert.deepEqual([alone.armed, alone.posts], [['gemini'], ['armed Gemini']]);
});

// [fork] /boost on the real send route: who is armed, whether the room wakes up, what is posted.
function sendBoost(body, state = { running: true }) {
  const armed = [];
  let started = 0;
  const { status, writes } = sendToRoom(body, { MEMBERS, name: (id) => MEMBERS[id].name, boostMode: () => 'auto', hasBoost: () => true,
    router: { arm: (id) => armed.push(id) }, tx: () => ({ boostArmed: (who) => `armed ${who}`, sep: ', ' }),
    saveUpload: () => 'images/p.png', saveDoc: () => 'files/d.pdf', room: { ...state }, startRoom: () => { started++; } });
  assert.equal(status, 200);
  return { armed, started, posts: writes };
}

test('/boost does not turn on a room the owner stopped, and wakes a sleeping one', () => {
  const stopped = sendBoost({ text: '/boost @Gemini hello' }, { running: false, sleeping: false });
  assert.deepEqual([stopped.armed, stopped.started], [['gemini'], 0]);
  assert.ok(sendBoost({ text: '/boost @Gemini' }, { running: false, sleeping: true }).started > 0);
});

test('/boost with only an attachment still posts it', () => {
  for (const [file, attach] of [[{ image: { data: 'x' } }, { path: 'images/p.png', upload: true }], [{ file: { data: 'x' } }, { path: 'files/d.pdf', doc: true }]]) {
    const { armed, posts } = sendBoost({ text: '/boost @Gemini', ...file });
    assert.deepEqual(armed, ['gemini']);
    assert.deepEqual([posts.at(-1).from, posts.at(-1).text, { ...posts.at(-1).attach }], ['user', '@Gemini', attach]);
  }
});

test('/boost arms every member it names', () => {
  assert.deepEqual(sendBoost({ text: '/boost @Gemini @Claude hello' }).armed.sort(), ['claude', 'gemini']);
});

test('a blank first search word does not hide the real one or let the file work through', { timeout: 3000 }, async (t) => {
  const { store, calls, run } = boostRoom(t);
  fs.writeFileSync(store.abs('keep.md'), 'keep');
  await run({ history_search: [' ', 'archive'], files: [{ op: 'delete', path: 'keep.md' }] }, { messages: ['done'] });
  assert.equal(calls.length, 2);
  assert.match(calls[1].turn, /archive entry 731/);
  assert.equal(fs.existsSync(store.abs('keep.md')), true);
});
