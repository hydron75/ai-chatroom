// [fork] K035/K017/K111/K095: offline client, link and setup regressions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { LANGS, LANG_DEFAULTS } from '../lib/i18n.mjs';
import { openLink, readLink } from '../lib/link-reader.mjs';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const app = read('public/app.js'), world = read('public/world.html'), setup = read('setup.mjs');
const part = (src, start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
const noop = () => {};

// [fork] K035: change the draft while the real send() awaits the request.
function sending(value) {
  const input = { value }, S = { replyTo: 1, pending: { name: 'a.png', data: 'photo' } };
  const response = Promise.withResolvers();
  const done = runInNewContext(part(app, 'async function send()', "$('#send').onclick") + '\nsend()', {
    S, input, api: () => response.promise, $: () => ({}), autosize: noop, closeMention() { S.mention = null; },
    toast: noop, t: String, clearReply() { S.replyTo = null; }, clearAttach() { S.pending = null; },
  });
  return { input, S, response, done };
}

test('K035: a failed send restores the text ahead of any new draft', async () => {
  for (const [text, draft, want] of [['sent', ' next ', 'sent\n next '], ['sent', '', 'sent'], ['', 'next', 'next']]) {
    const { input, S, response, done } = sending(text);
    input.value = draft;
    S.replyTo = 2;
    S.mention = { start: 4 }; // typed while waiting
    response.reject(new Error('offline'));
    await done;
    assert.equal(input.value, want);
    assert.equal(S.mention, null);
    assert.equal(S.replyTo, 2);
    assert.equal(S.pending.data, 'photo');
  }
});

test('K035: success clears only the sent reply target and attachment', async () => {
  for (const [target, want] of [[2, 2], [1, null]]) {
    const { input, S, response, done } = sending('sent');
    input.value = 'next';
    S.replyTo = target;
    response.resolve({ running: true });
    await done;
    assert.equal(input.value, 'next');
    assert.equal(S.replyTo, want);
    assert.equal(S.pending, null);
  }
});

// [fork] K017: run the actual listeners and message handlers, with rendering stubbed out.
function client(code, ctx) {
  const listeners = {};
  class EventSource {
    addEventListener(type, fn) { listeners[type] = fn; }
  }
  const load = runInNewContext(code + '\nconnect(); load', { EventSource, ...ctx });
  return { load, emit: (type, data) => listeners[type]({ data: JSON.stringify(data) }) };
}

const msg = (id) => ({ id, from: 'gpt', text: 'line ' + id });
const state = (...messages) => ({ room: {}, members: [], files: [], messages });
function chatClient() {
  const S = { room: {}, messages: [], byId: new Map(), unseen: 0, stuck: false };
  const requests = [], rendered = [];
  const code = part(app, 'function addMessage(', 'function toBottom(')
    + part(app, '// boot', "try { if (localStorage.getItem('ws-closed')");
  const chat = client(code, {
    S, api() { const req = Promise.withResolvers(); requests.push(req); return req.promise; },
    msgsBox: { append: (id) => rendered.push(id), querySelector: () => null }, buildMsg: (m) => m.id,
    $: () => ({}), t: String, renderRoom: noop, renderMembers: noop, renderAllMessages: noop,
    renderWs: noop, toBottom: noop, setMembers: noop, onFiles: noop, onNote: noop, onUsage: noop,
  });
  return { ...chat, S, requests, rendered };
}

test('K017: overlapping loads keep queued messages and updates in order without duplicate alerts', async () => {
  for (const olderFirst of [true, false]) {
    const { S, requests, rendered, load, emit } = chatClient();
    const older = load();
    emit('msg', msg(1));
    emit('room', { running: true });
    const newer = load();
    emit('msg', msg(2));
    emit('msgupdate', { ...msg(2), reactions: { ok: ['gpt'] } });
    if (olderFirst) { requests[0].resolve(state()); await older; }
    assert.deepEqual(rendered, []);
    requests[1].resolve({ ...state(msg(1)), room: { running: false } }); // newer than the queued room event
    await newer;
    emit('msg', msg(3));
    if (!olderFirst) { requests[0].resolve(state()); await older; }
    assert.deepEqual(S.messages.map((m) => m.id), [1, 2, 3]);
    assert.deepEqual(rendered, [2, 3]);
    assert.equal(S.unseen, 2);
    assert.equal(S.byId.get(2).reactions.ok[0], 'gpt');
    assert.equal(S.room.running, false);
  }
});

test('K017: if the newest load fails, events from before it are still applied', async () => {
  const { requests, rendered, load, emit } = chatClient();
  const older = load();
  emit('msg', msg(1));
  const newer = load();
  emit('msg', msg(2));
  requests[1].reject(new Error('offline'));
  await assert.rejects(newer, /offline/);
  requests[0].resolve(state());
  await older;
  assert.deepEqual(rendered, [1, 2]);
});

test('K017: a failed state load releases queued events before live events resume', async () => {
  const { requests, rendered, load, emit } = chatClient();
  const pending = load();
  emit('msg', msg(1));
  assert.deepEqual(rendered, []);
  requests[0].reject(new Error('offline'));
  await assert.rejects(pending, /offline/);
  emit('msg', msg(2));
  assert.deepEqual(rendered, [1, 2]);
});

function worldClient() {
  const blocks = new Map(), spoken = [], requests = [];
  const node = () => ({ style: {}, append: noop, hidden: true });
  const code = part(world, 'const chatLines =', "$('#rotate').onclick")
    + part(world, '// ---------- data ----------', '// ---------- loop ----------');
  const ctx = {
    blocks, meshes: new Map(), texCache: new Map(), USER_NAME: '', MEMBERS: { gpt: {} }, NAME_OF: String,
    $: node, document: { createElement: node, createTextNode: String }, say: (_, text) => spoken.push(text),
    buildGround: noop, rebuild: noop, flash: noop, setAvatars: noop, renderSigns: noop,
    fetch(url) {
      const req = Promise.withResolvers();
      requests.push({ url, reply: (data) => req.resolve({ json: () => data }), reject: req.reject });
      return req.promise;
    },
  };
  const chat = {};
  const viewer = client(code + '\nchat.lines = chatLines;', { ...ctx, chat });
  return { ...viewer, blocks, spoken, requests, lines: () => Array.from(chat.lines, (m) => m.text) };
}

test('K017: world queues block changes and chat across both requests, skipping snapshot messages', async () => {
  const { load, emit, blocks, spoken, requests, lines } = worldClient();
  const pending = load();
  emit('world', { changes: [[1, 2, 3, 'new']] });
  emit('msg', msg(1));
  requests[0].reply({ blocks: [[1, 2, 3, 'old']] });
  await new Promise(setImmediate);
  assert.equal(requests[1].url, '/api/state');
  emit('msg', msg(7));
  emit('msg', msg(8));
  requests[1].reply(state(...[1, 2, 3, 4, 5, 6, 7].map(msg)));
  await pending;
  assert.equal(blocks.get('1,2,3'), 'new');
  assert.deepEqual(lines(), [2, 3, 4, 5, 6, 7, 8].map((id) => msg(id).text));
  assert.deepEqual(spoken, ['line 8']);
});

test('K017: stale world responses cannot replace a newer load or discard events on failure', async () => {
  const { load, emit, blocks, requests } = worldClient();
  const older = load();
  emit('world', { changes: [[1, 2, 3, 'new']] });
  const newer = load();
  assert.equal(blocks.size, 0);
  requests[1].reject(new Error('offline'));
  await assert.rejects(newer, /offline/);
  assert.equal(blocks.get('1,2,3'), 'new');
  requests[0].reply({ blocks: [] });
  await older;
  assert.equal(blocks.get('1,2,3'), 'new');
});

test('K017: a superseded load cannot report a stale failure to the user', async () => {
  for (const { load, requests } of [chatClient(), worldClient()]) {
    const older = load(), newer = load();
    requests[0].reject(new Error('stale'));
    await assert.doesNotReject(older);
    requests[1].reject(new Error('offline'));
    await assert.rejects(newer, /offline/);
  }
});

// [fork] K111: intercept the HTTP boundary, including every redirect hop.
function fakePage(t, redirects, html) {
  const requests = [];
  t.mock.method(https, 'get', (url, opts, respond) => {
    const location = redirects[requests.length];
    requests.push(url.href);
    const res = Readable.from([Buffer.from(html)]);
    res.statusCode = location ? 302 : 200;
    res.headers = location ? { location } : { 'content-type': 'text/html' };
    respond(res);
    return res;
  });
  return requests;
}

test('K111: compare the final query and fragment independently against the original shared link', async (t) => {
  const source = 'https://example.invalid/go?q=posted#here';
  for (const [suffix, want] of [['?signed=private#here', '#here'], ['?q=posted#private', '?q=posted'],
    ['?q=posted#here', '?q=posted#here'], ['?signed=private#private', '']]) {
    const target = 'https://example.invalid/page' + suffix;
    const requests = fakePage(t, ['/via?signed=private#private', target], '<p>content</p>');
    const page = await readLink(source);
    assert.equal(requests.at(-1), target);
    assert.equal(page.url, 'https://example.invalid/page' + want);
    t.mock.restoreAll();
  }
  fakePage(t, [], '<p>' + source + '</p>');
  const direct = await readLink(source);
  assert.deepEqual([direct.url, direct.text], [source, source]);
});

test('K111: a redirect target written without a slash before the query is removed too', async (t) => {
  const target = 'https://other.invalid?key=private#hidden';
  fakePage(t, [target], `<p>content ${target} and ${target.split('#')[0]}</p>`);
  const page = await readLink('https://example.invalid/go');
  assert.equal(page.url, 'https://other.invalid/');
  assert.doesNotMatch(page.text, /private|hidden/);
});

test('K111: redirect targets echoed in page metadata and text stay out of the model prompt', async (t) => {
  const source = 'https://example.invalid/go';
  const via = 'https://other.invalid/file?key=intermediate';
  const target = via + '&sig=private#hidden';
  fakePage(t, [via, target], `<title>${target}</title><meta name="description" content="${via}">
    <p>content ${target} ${target.split('#')[0]}</p>`);
  const page = await openLink(source, [{ from: 'user', text: source }], {
    linkTitle: String, linkDates: () => '', linkNote: 'note', linkThin: 'thin',
  });
  assert.equal(page.rel, source);
  assert.match(page.text, /content https:\/\/other\.invalid\/file/);
  assert.doesNotMatch(page.text, /private|hidden|intermediate/);
});

// [fork] K095: run the reader and writer with an in-memory file, without running setup.
const configCode = part(setup, 'const T =', '// ---- output ----')
  + part(setup, 'function readConfig()', 'function resolveWithPath(')
  + part(setup, 'function canonical(', '// ---- test calls ----');
function config(text, lang) {
  const output = [], writes = [];
  const ctx = {
    fs: { existsSync: () => true, readFileSync: () => text, writeFileSync: (_, data) => writes.push(data) },
    path, ROOT: '.', CONFIG: 'fake.json', LANGS, LANG_DEFAULTS, pick: (table) => table[lang],
    say: (s) => output.push(s), red: String, green: String, dim: String, bold: String,
    portState: async () => 'free', yes: async () => false,
  };
  return { ...runInNewContext(configCode + '\n({ readConfig, configure })', ctx), output, writes };
}

test('K095: setup reads only objects during language and CLI detection', () => {
  for (const text of ['null', '[]', '"text"', '1', 'false', '{']) {
    assert.equal(JSON.stringify(config(text, 'en').readConfig()), '{}');
  }
  assert.equal(config('{"port":9000}', 'en').readConfig().port, 9000);
});

test('K095: setup explains invalid top-level values in all languages without writing', async () => {
  for (const [lang, expected] of [['ko', /객체/], ['en', /object/i], ['ja', /オブジェクト/]]) {
    for (const text of ['[1]', 'null', '"text"', '1', 'false']) {
      const { configure, output, writes } = config(text, lang);
      const result = await configure({ claude: 'fake' }, lang, lang);
      assert.equal(writes.length, 0);
      assert.equal(result, null);
      assert.match(output.join('\n'), expected);
    }
  }
});

test('N23: a reload keeps the newest seven world chat lines', async () => {
  const { load, emit, requests, lines } = worldClient();
  emit('msg', msg(1));
  const pending = load();
  requests[0].reply({ blocks: [] });
  await new Promise(setImmediate);
  requests[1].reply(state(...[1, 2, 3, 4, 5, 6, 7, 8].map(msg)));
  await pending;
  assert.deepEqual(lines(), [2, 3, 4, 5, 6, 7, 8].map((id) => msg(id).text));
});

test('N25: setup stops at a config file it cannot use instead of offering test calls', async () => {
  const code = part(setup, 'step(t.stepConfig);', 'let shortcut = false;');
  for (const [cfg, want] of [[null, []], [{ port: 9000 }, ['ask', 'call']]]) {
    const did = [], process = {};
    await runInNewContext(`(async () => { ${code} })()`, {
      t: {}, step: noop, say: noop, dim: String, pins: {}, lang: 'en', prevLang: 'en', ready: [1], bins: {}, process,
      configure: async () => cfg, yes: async () => did.push('ask'), testCalls: async () => did.push('call'),
    });
    assert.deepEqual(did, want);
    assert.equal(process.exitCode, cfg ? undefined : 1);
  }
});

test('N55: an absolute redirect also hides the path the page repeats without its host', async (t) => {
  fakePage(t, ['https://other.invalid/file?key=private#hidden'], '<p>open /file?key=private#hidden or /file?key=private</p>');
  const page = await readLink('https://example.invalid/go');
  assert.equal(page.text.trim(), 'open /file or /file');
});
