// [fork] Exercise real turns without starting the server or calling a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store } from '../lib/store.mjs';
import { Router } from '../lib/router.mjs';
import { MEMBERS, displayName, canGenerateImage } from '../lib/members.mjs';
import { buildBrief, buildTurn, parseAction, modelLabel, splitBubbles } from '../lib/prompt.mjs'; // [fork] Shared bubble limits.
import { pick, getLang, setLang } from '../lib/i18n.mjs';
import { searchHistory } from '../lib/history-search.mjs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const turnCode = server.slice(server.indexOf('const SPEEDS ='), server.indexOf('const MIME ='));
const files = [{ op: 'delete', path: 'keep.md' }];
const open = { open: 'keep.md' };

function turnRoom(t, text = 'hello') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-fixes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const calls = [], logs = [], builds = [];
  store.log = (_, line) => logs.push(line);
  fs.writeFileSync(store.abs('keep.md'), 'keep');
  const noop = () => {};
  const cfg = {
    userName: 'Host', roomName: 'Room',
    agents: { claude: { model: 'base', boost: { model: 'strong' } } },
    boost: { mode: 'auto', selfCooldownSec: 60 }, speed: 'normal', historyForPrompt: 20, webSearch: true,
  };
  const adapters = { canSee: () => true, canReadPdf: () => true, maxPromptChars: () => 100000 };
  const { agents, room, runTurn, router } = runInNewContext(turnCode + '\n({ agents, room, runTurn, router })', {
    cfg, store, adapters, fs, AI_IDS: ['claude'], avail: { claude: true },
    Router, MEMBERS, displayName, canGenerateImage, pick, getLang, buildBrief, buildTurn, parseAction, modelLabel, splitBubbles, // [fork]
    world: {
      summary: () => '', look: () => 'map', begin: noop, commit: noop,
      undo() { builds.push('undo'); return { changes: [] }; },
      apply() { builds.push('build'); return { changes: [], notes: [] }; },
    },
    searchHistory, openLink: async (rel) => ({ rel, text: 'page' }), openPdf: (f, pdf) => ({ rel: f.rel, pdf }),
    devBridge: { notify: noop }, reminders: { list: [] }, withApiTag: (_, fn) => fn(), formatUsageLog: () => '',
    pushUsageSoon: noop, setInterval: noop, setTimeout: (fn) => fn(), console: { log: noop },
    Date: class extends Date { static now() { return 1700000000000; } },
  });
  room.running = true;
  const a = agents.claude;
  const request = store.addMessage({ from: 'user', text });
  const run = async (...replies) => {
    const expectedCalls = calls.length + replies.length;
    adapters.chat = async (_, brief, turn, { boost, images }) => {
      calls.push({ brief, turn, boost, images });
      const act = replies.shift();
      return act ? { ok: true, text: typeof act === 'string' ? act : JSON.stringify(act) } : { ok: false, detail: 'offline failure' };
    };
    a.reason = 'urgent';
    await runTurn(a);
    assert.equal(calls.length, expectedCalls);
  };
  const chat = () => store.messages.filter((m) => m.from === a.id).map((m) => m.text);
  return { store, a, request, router, run, calls, logs, builds, chat };
}

// [fork] Repeated and out-of-order lookups must not authorize side effects.
for (const [label, first, last] of [
  ['open after open', [open], open],
  ['history_search after open', [open], { history_search: 'again' }],
  ['world_look after world_look', [{ world_look: 'all' }], { world_look: 'again' }],
  ['history_search after history_search', [{ history_search: 'hello' }], { history_search: 'again' }],
  ['fetch after fetch', [{ fetch: 'page' }], { fetch: 'again' }],
  ['world_shot after a boosted follow-up', [open, { boost: 'inspect' }], { world_shot: true }],
]) {
  test(`${label} keeps only the final chat`, async (t) => {
    const { store, a, run, request, builds, chat, logs } = turnRoom(t);
    await run(...first, {
      ...last, messages: ['waiting'], reply_to: request.id, files, build_undo: true,
      build: [{ at: [1, 1, 1], block: 'stone' }], note_add: 'bad', react: { id: request.id, emoji: '👍' },
    });
    assert.equal(a.lastError, '');
    assert.deepEqual(chat(), ['waiting']);
    assert.deepEqual({ kept: fs.existsSync(store.abs('keep.md')), builds }, { kept: true, builds: [] });
    assert.equal(store.lastMessage().replyTo, request.id);
    assert.equal(store.readNote(a.id), '');
    assert.deepEqual(request.reactions, {});
    assert.equal(logs.filter((s) => s.includes('pending lookup')).length, 1);
  });
}

test('a completed lookup chain runs the final file operation', async (t) => {
  const { a, run, store, chat } = turnRoom(t);
  await run({ world_look: 'all' }, { history_search: 'hello' }, { messages: ['done'], files });
  assert.equal(a.lastError, '');
  assert.deepEqual(chat(), ['done']);
  assert.equal(fs.existsSync(store.abs('keep.md')), false);
});

// [fork] A default call cannot start another boost in the same turn.
for (const lang of ['ko', 'en', 'ja']) {
  test(`${lang} omits boost instructions and cooldown on fallback, lookup and text retry`, async (t) => {
    const previous = getLang();
    t.after(() => setLang(previous));
    setLang(lang);
    const { default: pack } = await import(`../lib/prompts/${lang}.mjs`);
    const { store, calls, run, a, chat } = turnRoom(t);
    fs.writeFileSync(store.abs('doc.pdf'), 'mock');
    await run({ boost: 'inspect' }, null, { open: 'doc.pdf' }, null, { messages: ['done'] });
    assert.equal(a.lastError, '');
    assert.deepEqual(chat(), ['done']);
    assert.deepEqual(calls.map((c) => [c.boost, c.images.length]), [[false, 0], [true, 0], [false, 0], [false, 1], [false, 0]]);
    assert.ok(calls[0].brief.includes('"boost"'));
    assert.ok(calls[1].brief.includes('strong'));
    for (const { brief, turn } of calls.slice(2)) {
      assert.ok(!brief.includes('"boost"') && !brief.includes('strong'));
      assert.ok(!turn.includes(pack.turn.deepWait(60)));
    }
  });
}

test('a boost-only fallback records a model error and exhausts three retries', async (t) => {
  const { store, request, run, a, calls, chat } = turnRoom(t, '@Claude think hard');
  const empty = { action: 'say', boost: 'again', messages: ['  '], files: [], reply_to: 1 };
  for (let attempt = 1; attempt <= 4; attempt++) {
    await run(null, attempt % 2 ? empty : { action: 'pass', deep: 'again' });
    assert.equal(a.fails, attempt);
    assert.ok(a.lastError);
    const retry = store.state.turnRetries[a.id];
    if (attempt <= 3) {
      assert.equal(retry.counts[request.id], attempt);
      assert.ok(a.seen < request.id);
    } else {
      assert.equal(retry, null);
      assert.ok(a.seen >= request.id);
    }
  }
  assert.equal(calls.length, 8);
  assert.deepEqual(chat(), []);
});

test('a boost-only fallback after a lead-in reports failure without replaying it', async (t) => {
  const { a, store, run, chat } = turnRoom(t);
  await run({ boost: 'inspect', messages: ['wait'] }, null, { boost: 'again' });
  assert.deepEqual(chat(), ['wait']);
  assert.equal(a.fails, 1);
  assert.ok(a.lastError);
  assert.equal(store.state.turnRetries[a.id], null);
});

test('incomplete actions cannot mask a boost-only fallback', async (t) => {
  const { a, run, router, store } = turnRoom(t);
  router.arm(a.id);
  await run(null, { boost: 'again', react: { id: 1, emoji: '' }, image: { prompt: ' ' }, files: [null] });
  assert.equal(a.fails, 1);
  assert.ok(store.state.turnRetries[a.id]);
});

test('a boost-only reply after a fallback lookup records failure without retrying', async (t) => {
  const { a, store, run, router, chat } = turnRoom(t);
  router.arm(a.id);
  await run(null, open, { action: 'pass', deep: 'again' });
  assert.deepEqual(chat(), []);
  assert.equal(a.fails, 1);
  assert.ok(a.lastError);
  assert.equal(store.state.turnRetries[a.id], null);
});

test('fallback accepts a boost alongside chat or a file operation', async (t) => {
  const { store, router, run, a, chat } = turnRoom(t);
  router.arm(a.id);
  await run(null, { boost: 'again', messages: 'done' });
  assert.equal(a.lastError, '');
  assert.deepEqual(chat(), ['done']);
  router.arm(a.id);
  await run(null, { deep: 'again', action: 'pass', files });
  assert.equal(a.lastError, '');
  assert.equal(fs.existsSync(store.abs('keep.md')), false);
});

// [fork] A failed re-ask needs either surviving chat or a recorded error.
for (const [label, replies, expected] of [
  ['no chat', [open, null], []],
  ['empty chat', [{ ...open, messages: [] }, null], []],
  ['blank chat', [{ ...open, messages: ['  '] }, null], []],
  ['saved chat', [{ ...open, messages: ['saved'], files }, null], ['saved']],
  ['no lead-in', [open, { boost: 'inspect' }, null, null], []],
  ['only a lead-in', [open, { boost: 'inspect', messages: ['wait'] }, null, null], ['wait']],
  ['a lead-in and saved chat', [open, { boost: 'inspect', messages: ['wait', 'saved'], files }, null, null], ['wait', 'saved']],
]) {
  test(`a model failure after open with ${label} preserves chat once and never retries`, async (t) => {
    const { store, a, run, chat, request } = turnRoom(t);
    await run(...replies);
    assert.deepEqual(chat(), expected);
    assert.equal(a.lastError, expected.includes('saved') ? '' : 'offline failure');
    assert.equal(a.fails, expected.includes('saved') ? 0 : 1);
    assert.equal(store.state.turnRetries[a.id], null);
    assert.ok(a.seen >= request.id);
    assert.ok(fs.existsSync(store.abs('keep.md')));
  });
}

test('a missing file without chat still ends the turn quietly', async (t) => {
  const { a, run, chat } = turnRoom(t);
  await run({ open: 'missing.md' });
  assert.equal(a.lastError, '');
  assert.deepEqual(chat(), []);
});

// [fork] Check the actual bubble limits before perform can clip plain prose.
for (const [label, text] of [
  ['a 4000-character paragraph', 'a'.repeat(4000)],
  ['a long paragraph and three short ones', ['가'.repeat(3900), 'b', 'c', 'd'].join('\n\n')],
  ['an oversized fourth bubble', ['a', 'b', 'c', 'd'.repeat(1900), 'e'.repeat(1900)].join('\n\n')],
  ['an emoji at the limit', 'a'.repeat(1999) + '😀' + 'b'.repeat(1999)],
  ['a first sentence that ends past the limit', '가'.repeat(2000) + '누락금지'.repeat(100) + '. 끝'],
  ['early breaks before a long unbroken suffix', 'a\n\nb\nc. ' + '😀'.repeat(1996)],
]) {
  test(`plain prose preserves ${label} in at most four intact bubbles`, () => {
    const { messages } = parseAction(text);
    assert.ok(messages.length <= 4);
    assert.ok(messages.every((s) => s.length > 0 && s.length <= 2000 && s.isWellFormed()));
    assert.equal(messages.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  });
}

test('plain prose keeps short paragraphs and merges overflow into the fourth bubble as before', () => {
  assert.deepEqual(parseAction('a\n\nb').messages, ['a', 'b']);
  assert.deepEqual(parseAction('a\n\nb\n\nc\n\nd\n\ne').messages, ['a', 'b', 'c', 'd\n\ne']);
  assert.equal(parseAction('a'.repeat(4001)), null);
});

test('long prose prefers paragraph, line, sentence and word boundaries in order', () => {
  for (const [separator, tail] of [['\n\n', 'line\nend. word'], ['\n', 'end. word'], ['。', 'a word'], [' ', 'word']]) {
    const prefix = 'a'.repeat(1900) + separator;
    const text = prefix + tail + 'z'.repeat(200);
    assert.deepEqual(parseAction(text).messages, [prefix.trimEnd(), tail + 'z'.repeat(200)]);
  }
});

test('a turn posts all fenced prose and still caps each JSON message at 2000 characters', async (t) => {
  const { a, run, chat } = turnRoom(t);
  const text = 'a'.repeat(2000) + 'b'.repeat(2000);
  await run('```\n' + text + '\n```');
  assert.equal(a.lastError, '');
  assert.equal(chat().join(''), text);
  await run({ messages: [text] });
  assert.equal(a.lastError, '');
  assert.deepEqual(chat().slice(2), [text.slice(0, 2000), text.slice(2000)]); // [fork] Both halves, in order.
});

// [fork] R01: a blank lookup field is not a lookup, in the first reply or in the final one.
const blanks = [{ open: '   ' }, { open: {} }, { history_search: [] }, { history_search: ['', ' '] }, { fetch: ' \n' },
  { world_look: ' ' }, { world_shot: [] }, { boost: '  ' }, { deep: [] }, { fetch: { url: ' ' } }, { history_search: { q: '' } }];
for (const blank of blanks) {
  test(`${JSON.stringify(blank)} neither starts a lookup nor cancels the file work beside it`, async (t) => {
    const { store, a, run, chat } = turnRoom(t);
    const write = (path) => ({ messages: [path], files: [{ op: 'write', path, content: 'new' }], ...blank });
    await run(write('first.md'));
    await run(open, write('final.md'));
    assert.equal(a.lastError, '');
    assert.deepEqual(chat(), ['first.md', 'final.md']);
    assert.deepEqual(['first.md', 'final.md'].map((f) => fs.existsSync(store.abs(f))), [true, true]);
  });
}

test('world_look and world_shot without options are still lookups that hold back other work', async (t) => {
  for (const look of [{ world_look: {} }, { world_look: true }, { world_shot: {} }, { world_shot: true }]) {
    const { store, run, logs } = turnRoom(t);
    await run(open, { ...look, files });
    assert.ok(fs.existsSync(store.abs('keep.md')));
    assert.equal(logs.filter((s) => s.includes('pending lookup')).length, 1);
  }
  const { calls, run } = turnRoom(t);
  await run({ world_look: {} }, { messages: ['done'] });
  assert.match(calls[1].turn, /map/);
});

test('R01: a blank entry before the real one does not hide it', async (t) => {
  const { a, run, calls, chat } = turnRoom(t);
  await run({ fetch: [' ', 'target.example'] }, { messages: ['done'] });
  assert.match(calls[1].turn, /target\.example/);
  assert.deepEqual([a.lastError, chat()], ['', ['done']]);
});

test('R03: a pass with a blank boost ends the turn after the fallback', async (t) => {
  const { a, run, router, store } = turnRoom(t);
  router.arm(a.id);
  await run(null, { action: 'pass', boost: '   ' });
  assert.equal(a.lastError, '');
  assert.equal(store.state.turnRetries[a.id], null);
});

// [fork] R02: the retry cannot boost either while the cooldown runs.
for (const lang of ['ko', 'en', 'ja']) {
  test(`R02: a ${lang} retry during the boost cooldown is not offered boost and keeps its error and budget`, async (t) => {
    const previous = getLang();
    t.after(() => setLang(previous));
    setLang(lang);
    const { a, run, router, store, calls, request, chat } = turnRoom(t);
    a.lastSelfBoostAt = 1700000000000;
    router.arm(a.id);
    await run(null, { boost: 'inspect' });
    for (let n = 2; n <= 3; n++) {
      await run({ boost: 'inspect' });
      assert.ok(!calls.at(-1).brief.includes('"boost"'));
      assert.ok(a.lastError);
      assert.equal(store.state.turnRetries[a.id].counts[request.id], n);
    }
    await run({ messages: ['done'], boost: 'inspect' });
    assert.deepEqual(chat(), ['done']);
    assert.equal(a.lastError, '');
    assert.equal(store.state.turnRetries[a.id], null);
  });
}

test('R02: a retry may still boost itself once the cooldown is over', async (t) => {
  const { a, run, calls, chat } = turnRoom(t);
  await run(null);
  await run({ boost: 'inspect' }, { messages: ['done'] });
  assert.ok(calls[1].brief.includes('"boost"'));
  assert.equal(calls[2].boost, true);
  assert.deepEqual(chat(), ['done']);
});

test('R06: a boost-only answer to a delivered PDF is not reported as an unreadable PDF', async (t) => {
  const { a, store, run, router, calls } = turnRoom(t);
  fs.writeFileSync(store.abs('doc.pdf'), 'mock');
  router.arm(a.id);
  await run({ open: 'doc.pdf' }, null, { boost: 'again' });
  assert.deepEqual(calls.map((c) => c.images.length), [0, 1, 1]);
  assert.ok(a.lastError);
  assert.equal(a.fails, 1);
});

// [fork] N08: a pass does not talk, not even as a lead-in.
test('N08: a pass that asks for boost posts nothing before or after a lookup, and a normal lead-in still posts once', async (t) => {
  const quiet = { action: 'pass', boost: 'inspect', messages: ['hidden'] };
  for (const [replies, want] of [
    [[{ action: 'pass', show: ' ', messages: ['hidden'] }], []],
    [[{ ...quiet, show: {} }, { messages: ['done'] }], ['done']],
    [[quiet, { messages: ['done'] }], ['done']],
    [[open, quiet, { messages: ['done'] }], ['done']],
    [[open, { ...quiet, action: 'say', messages: ['  ', 'wait', 'saved'] }, null, null], ['wait', 'saved']],
  ]) {
    const { run, chat } = turnRoom(t);
    await run(...replies);
    assert.deepEqual(chat(), want);
  }
});

test('R07: long prose is not cut inside an address or a number', () => {
  for (const word of ['https://example.org/guide?a=1', '3.14159']) {
    const text = `참고 ${word} ` + '설명 '.repeat(680);
    const { messages } = parseAction(text);
    assert.ok(messages[0].startsWith(`참고 ${word} 설명`), messages[0].slice(0, 60));
    assert.equal(messages.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  }
  const ended = 'a'.repeat(1998) + '. ' + 'b'.repeat(300);
  assert.equal(parseAction(ended).messages[0], 'a'.repeat(1998) + '.');
});

test('R11: a fallback that adds boost to a lookup or a note is handled, not rejected', async (t) => {
  const { a, store, run, router, calls, chat } = turnRoom(t);
  router.arm(a.id);
  await run(null, { boost: 'again', open: 'keep.md' }, { messages: ['done'] });
  assert.match(calls[2].turn, /keep\.md/);
  assert.deepEqual([a.lastError, chat()], ['', ['done']]);
  router.arm(a.id);
  await run(null, { boost: 'again', note_add: 'remember this' });
  assert.equal(a.lastError, '');
  assert.match(fs.readFileSync(path.join(store.notesDir, `${a.id}.md`), 'utf8'), /remember this/);
});

test('a reply given as one string is not lost when the boosted and default calls both fail', async (t) => {
  const { a, run, chat } = turnRoom(t);
  await run(open, { boost: 'inspect', messages: 'saved' }, null, null);
  assert.deepEqual([chat(), a.lastError, a.fails], [['saved'], '', 0]);
});
