// [fork] Exercise startup and turns with real storage and a scripted, offline adapter.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { Store } from '../lib/store.mjs';
import { Router } from '../lib/router.mjs';
import { MEMBERS, displayName, canGenerateImage } from '../lib/members.mjs';
import * as prompt from '../lib/prompt.mjs';
import { pick, getLang, setLang } from '../lib/i18n.mjs';
import { openPdf, pdfPages } from '../lib/pdf.mjs';
afterEach(assertNoBlockedCalls);

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const turnCode = server.slice(server.indexOf('const SPEEDS ='), server.indexOf('const MIME ='));
const noop = () => {};
function home(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'five-fixes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data'));
  if (state !== undefined) fs.writeFileSync(path.join(dir, 'data', 'state.json'), state);
  return dir;
}

function language(t, lang) {
  const previous = getLang();
  t.after(() => setLang(previous));
  setLang(lang);
}

function boot(dir) {
  const store = new Store(dir);
  store.log = noop;
  const cfg = {
    userName: 'Host', speed: 'normal', historyForPrompt: 20, boost: { mode: 'auto', selfCooldownSec: 60 },
    agents: { claude: { model: 'base', boost: { model: 'strong' } }, gpt: { model: 'second' } },
  };
  const adapters = { canSee: () => true, canReadPdf: () => true, maxPromptChars: () => 100000 };
  const { agents, room, runTurn } = runInNewContext(turnCode + '\n({ agents, room, runTurn })', {
    cfg, store, fs, adapters, AI_IDS: ['claude', 'gpt'], avail: { claude: true, gpt: true },
    Router, MEMBERS, displayName, canGenerateImage, pick, getLang, ...prompt, openPdf,
    reminders: { list: [] }, devBridge: { notify: noop }, world: { summary: () => '', begin: noop, commit: noop },
    withApiTag: (_, fn) => fn(), formatUsageLog: () => '', pushUsageSoon: noop, console: { log: noop, warn: noop },
    setInterval: noop, clearTimeout: noop, setTimeout: (fn, ms) => { if (ms !== 500) fn(); },
  });
  const a = agents.claude;
  const calls = [];
  async function run(...replies) {
    room.running = true;
    store.addMessage({ from: 'user', text: 'hello' });
    adapters.chat = async (_, brief, turn, { boost, images }) => {
      calls.push({ brief, turn, boost, images });
      const next = replies.shift();
      const act = typeof next === 'function' ? next() : next;
      return act ? { ok: true, text: JSON.stringify(act) } : { ok: false, detail: 'offline failure' };
    };
    a.reason = 'urgent';
    await runTurn(a);
    return store.messages.filter((m) => m.from === a.id).map((m) => m.text);
  }
  return { store, room, cfg, a, calls, run };
}

// [fork] Read the saved state before any timer or second boot can repair it.
const off = { claude: false, gpt: false };
for (const [lang, notice] of [['ko', /손상.*멤버.*켜/], ['en', /corrupt.*members.*turn on/i], ['ja', /破損.*メンバー.*オン/]]) {
  test(`damaged state disables all members immediately and posts once in ${lang}`, (t) => {
    language(t, lang);
    t.mock.method(console, 'warn', noop);
    const dir = home(t, '{');
    const { store, room } = boot(dir);
    assert.deepEqual({ ...room.enabled }, off);
    assert.deepEqual(new Store(dir).state.room.enabled, off);
    assert.equal(store.lastMessage().from, 'system');
    assert.match(store.lastMessage().text, notice);
    assert.equal(boot(dir).store.messages.length, 1);
  });
}

test('a saved state without trustworthy room settings fails closed even with current seen positions', (t) => {
  for (const room of [{}, { enabled: [] }, { enabled: null }, { enabled: 'yes' }, null, [], false, 'bad']) for (const seen of [{ claude: 0, gpt: 0 }, 'broken', 1]) {
    const dir = home(t, JSON.stringify({ room, seen }));
    const { store } = boot(dir);
    assert.deepEqual(new Store(dir).state.room.enabled, off);
    assert.equal(store.messages.length, 1);
    assert.equal(boot(dir).store.messages.length, 1);
  }
});

test('a crash after quarantine and a failed save cannot turn recovery into a fresh room', (t) => {
  t.mock.method(console, 'warn', noop);
  const dir = home(t, 'null');
  const { stateFile } = new Store(dir);
  assert.ok(!fs.existsSync(stateFile));
  const save = t.mock.method(Store.prototype, 'saveState', () => { throw new Error('disk full'); });
  assert.deepEqual({ ...boot(dir).room.enabled }, off);
  assert.ok(save.mock.callCount() > 0);
  save.mock.restore();
  const { store } = boot(dir);
  assert.deepEqual(new Store(dir).state.room.enabled, off);
  assert.equal(store.messages.length, 1);
});

test('only state damage disables members, not new IDs, a fresh room or workspace metadata', (t) => {
  const dir = home(t);
  t.mock.method(console, 'warn', noop);
  fs.writeFileSync(path.join(dir, 'data', 'workspace-meta.json'), '{');
  const { room, store } = boot(dir);
  assert.deepEqual({ ...room.enabled }, { claude: true, gpt: true });
  assert.equal(store.messages.length, 0);
  room.enabled = { claude: false };
  store.saveState();
  fs.writeFileSync(store.stateFile + '.corrupt-1', 'old');
  assert.deepEqual({ ...boot(dir).room.enabled }, { claude: false, gpt: true });
  fs.writeFileSync(store.stateFile, '{"seen":{"claude":0}}');
  assert.deepEqual({ ...boot(dir).room.enabled }, { claude: true, gpt: true });
  fs.writeFileSync(store.stateFile, '{"room":{"enabled":[]}}');
  assert.deepEqual({ ...boot(dir).room.enabled }, off);
});

// [fork] JSON, lead-ins and recovery must agree on the content and the bubble limits.
const checkBubbles = (chat) => {
  assert.ok(chat.length > 0 && chat.length <= 4);
  assert.ok(chat.every((s) => s.length > 0 && s.length <= 2000 && s.isWellFormed()));
};
test('long JSON strings and arrays keep the suffix, surrogate pairs and short later messages', async (t) => {
  const long = 'a'.repeat(1999) + '😀' + 'b'.repeat(1999);
  for (const messages of [long, ['start', long, 'end', 'four', 'five'], ['a', 'b', 'c', 'd', long], ['x'.repeat(7999), 'y'],
    ['a'.repeat(1999) + '😀' + 'b'.repeat(1000), 'c'.repeat(4997)]]) {
    const chat = await boot(home(t)).run({ messages });
    checkBubbles(chat);
    assert.ok(chat.join('').replace(/\s/g, '') === [].concat(messages).join(''));
  }
  const short = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(await boot(home(t)).run({ messages: short }), short.slice(0, 4));
});

for (const [lang, end] of [['ko', /잘렸/], ['en', /truncated|cut off/i], ['ja', /省略|切れ/]]) {
  test(`overflow is announced inside the last intact bubble in ${lang}`, async (t) => {
    language(t, lang);
    for (const messages of [['😀'.repeat(1000000)], ['a'.repeat(2001), 'b'.repeat(2000), 'c'.repeat(2000), 'd'.repeat(1999), 'lost']]) {
      const chat = await boot(home(t)).run({ messages });
      checkBubbles(chat);
      assert.equal(chat.length, 4);
      assert.match(chat.at(-1).slice(-60), end);
    }
  });
}

test('a failed boost after open keeps the whole long lead-in and remaining chat exactly once', async (t) => {
  for (const messages of [[' ', 'x'.repeat(2100), 'last'], ['x'.repeat(2100), 'a', 'b', 'c', 'last'], ['wait', 'z'.repeat(6200)]]) {
    const { store, run } = boot(home(t));
    fs.writeFileSync(store.abs('read.md'), 'read');
    const chat = await run({ open: 'read.md' }, { boost: 'more', messages }, null, null);
    assert.ok(chat.every((s) => s.length <= 2000)); // the lead-in and the kept reply are posted separately, up to four each
    assert.ok(chat.join('').replace(/\s/g, '') === messages.join('').trim());
  }
});

test('a successful boost sees the complete long lead-in without posting the saved reply', async (t) => {
  for (const lookup of [[], [{ open: 'read.md' }]]) for (const unused of ['unused', 'x'.repeat(6200)]) {
    const { store, run, calls } = boot(home(t));
    fs.writeFileSync(store.abs('read.md'), 'read');
    const lead = 'a'.repeat(1999) + '😀tail';
    const chat = await run(...lookup, { boost: 'inspect', messages: [lead, unused] }, { messages: ['answer'] });
    assert.deepEqual(calls.map((c) => c.boost), [...lookup.map(() => false), false, true]);
    assert.match(calls.at(-1).turn, /😀tail/);
    assert.equal(chat.join(''), lead + 'answer');
  }
});

test('only string actions are normalized and pass stays silent except with show', async (t) => {
  assert.equal(prompt.parseAction('{"action":"  PaSS "}').action, 'pass');
  assert.equal(prompt.parseAction('{"action":" SAY "}').action, 'say');
  assert.equal(prompt.parseAction('{"action":42}').action, 42);
  const reply = { action: ' Pass ', messages: ['text'] };
  assert.deepEqual(await boot(home(t)).run(reply), []);
  const { store, run } = boot(home(t));
  fs.writeFileSync(store.abs('p.png'), 'picture');
  assert.deepEqual(await run({ ...reply, show: 'p.png' }), ['text', '']);
  assert.equal(store.lastMessage().attach.path, 'p.png');
});

// [fork] One extra default call per turn, even if a lookup follows.
const boost = { boost: 'inspect' };
for (const [lang, mode, note] of [['ko', 'cooldown', /진심모드.*바로 답/], ['en', 'manual', /Boost mode.*answer now/i], ['ja', 'unconfigured', /本気モード.*今すぐ/]]) {
  test(`a boost-only request during ${mode} gets one direct answer prompt in ${lang}`, async (t) => {
    language(t, lang);
    const { a, room, cfg, calls, run } = boot(home(t));
    if (mode === 'cooldown') a.lastSelfBoostAt = Date.now();
    else if (mode === 'manual') room.boostMode = mode;
    else cfg.agents.claude.boost = null;
    const before = a.lastSelfBoostAt;
    assert.deepEqual(await run(boost, { messages: ['done'] }), ['done']);
    assert.deepEqual(calls.map((c) => c.boost), [false, false]);
    assert.match(calls[1].turn, note);
    assert.doesNotMatch(calls[1].brief, /"boost"|strong/);
    assert.equal(a.lastSelfBoostAt, before);
    assert.equal(a.lastError, '');
  });
}

test('a repeated request, including after a lookup, reports BoostOnlyError without another call', async (t) => {
  language(t, 'en');
  for (const middle of [[], [{ open: 'read.md' }]]) {
    const { store, room, a, calls, run } = boot(home(t));
    fs.writeFileSync(store.abs('read.md'), 'read');
    room.boostMode = 'off';
    assert.deepEqual(await run(boost, ...middle, { deep: 'again' }), []);
    assert.equal(calls.length, 2 + middle.length);
    assert.match(a.lastError, /requested Boost mode again/);
    assert.equal(a.fails, 1);
  }
});

// [fork] A one-page file with a valid cross-reference chain. {n} in a section is the offset of section n.
function pdf(body = '', sections = ['xref\n0 1\n0000000000 65535 f \ntrailer <</Size 9>>'], lead = '') {
  let text = '%PDF-1.7\n1 0 obj <</Type/Page>> endobj\n' + body;
  const at = [];
  for (const s of sections) {
    at.push(text.length);
    text += s.replace(/\{(\d)\}/g, (_, n) => at[n]) + `\nstartxref\n${at.at(-1)}\n%%EOF\n`;
  }
  return Buffer.from(lead + text, 'latin1');
}
test('a default re-ask keeps the actual PDF, recovering earlier chat only on failure', async (t) => {
  for (const answer of [{ messages: ['done'] }, null, boost]) {
    const { store, room, calls, run } = boot(home(t));
    const file = store.abs('doc.pdf');
    fs.writeFileSync(file, pdf());
    room.boostMode = 'off';
    const chat = await run({ open: 'doc.pdf', messages: ['saved'], note_add: 'skip' }, boost, answer);
    assert.deepEqual(calls.map((c) => [...c.images]), [[], [file], [file]]);
    assert.deepEqual(chat, answer?.messages ?? ['saved']);
    assert.equal(store.readNote('claude'), '');
  }
});

test('an unavailable boost retries only a live request with no pass, chat or other work', async (t) => {
  for (const kind of ['cancel', 'room', 'member', 'pass', 'chat', 'note', 'empty']) {
    const { store, room, calls, a, run } = boot(home(t));
    room.boostMode = 'off';
    const chat = await run(() => {
      if (kind === 'cancel') a.turn.cancel();
      if (kind === 'room') room.running = false;
      if (kind === 'member') room.enabled.claude = false;
      if (kind === 'pass') return { ...boost, action: ' PASS ' };
      if (kind === 'chat') return { ...boost, messages: ['chat'] };
      if (kind === 'note') return { ...boost, note_add: 'note' };
      return boost;
    }, { messages: ['answer'] });
    assert.equal(calls.length, kind === 'empty' ? 2 : 1, kind);
    assert.deepEqual(chat, kind === 'empty' ? ['answer'] : kind === 'chat' ? ['chat'] : []);
    if (kind === 'note') assert.match(store.readNote('claude'), /note/);
  }
});

// [fork] Encryption is a key of a trailer or cross-reference stream dictionary, found by following startxref.
const stream = (dict, data = '') => `2 0 obj <<${dict} /Length ${data.length}>>\nstream\n${data}\nendstream\nendobj\n`;
const table = (dict) => `xref\n0 1\n0000000000 65535 f \ntrailer <<${dict}>>`;
const quoted = stream('', 'BT (/Encrypt 1 0 R) Tj ET');
test('a PDF with /Encrypt in content, strings, comments, nested or ordinary dictionaries is readable', () => {
  for (const body of [
    quoted, '2 0 obj << /Encrypt 1 0 R >> endobj\n', stream('', 'BT (endstream trailer <</Encrypt 1 0 R>>) Tj ET'),
    '3 0 obj 47 endobj\n2 0 obj <</Length 3 0 R>>\nstream\n(endstream trailer <</Encrypt 1 0 R>>)\nendstream\nendobj\n',
    '2 0 % note\nobj <<>>\nstream\n(/Encrypt 1 0 R)\nendstream\nendobj\n',
  ]) assert.equal(pdfPages(pdf(body)), 1, body);
  for (const dict of [
    '/Info (nested (>>) /Encrypt 1 0 R) % /Encrypt <<\n /Size 3', '/Info << /Tag <AB>>> /EncryptMetadata false', '/Info << /Encrypt 1 0 R >>',
  ]) {
    assert.equal(pdfPages(pdf(quoted, [table(dict)])), 1, dict);
    assert.equal(pdfPages(pdf(quoted, [stream('/Type/XRef ' + dict + '\n')])), 1, dict);
  }
  assert.equal(pdfPages(pdf(quoted, [table(''), table('/Prev {0}'), stream('/Type/XRef /Prev {1}')])), 1);
  assert.equal(pdfPages(pdf(quoted, undefined, 'junk before the header\n')), 1);
});

test('PDF encryption is found behind nested dictionaries, escapes, updates and hybrid files', () => {
  for (const key of ['/Encrypt 1 0 R', '/Info << /Tag <AB>>> /#45ncrypt 1 0 R', '/Info <<>> /Encrypt% comment\n<< /Filter /Standard >>', '/Encr#79pt<<>>']) {
    for (const sections of [
      [table(key)], [stream('/Type/XRef' + key)], [stream(key + '/Ty#70e /XR#65f')], [stream(key)],
      [table(key), table('/Prev {0}')], [table(''), table('/Prev {0}' + key)], [stream('/Type/XRef' + key), table('/XRefStm {0}')],
      [table(key), stream('/Type/XRef /Pr#65v {0}')],
    ]) assert.equal(pdfPages(pdf('', sections)), 0, sections.join('\n'));
  }
  assert.equal(pdfPages(pdf('', [table('/Encrypt 1 0 R')], 'junk\n')), 0);
});

test('a PDF that names /Encrypt is refused when its chain cannot be followed, and is unaffected without the name', () => {
  for (const sections of [[], ['nothing here'], [table('/Prev 5')], [table('/Prev /X')], ['xref\n0 1\ntrailer <</Size 2'], [table('/Prev 99999999')]]) {
    assert.equal(pdfPages(pdf(quoted, sections)), 0, sections.join());
  }
  for (const body of ['', stream('', 'bytes').replace('/Length 5', '/Length 900000'), stream('/EncryptMetadata false', 'bytes').replace('/Length 5', '/Length 3'), 'stray obj\n']) {
    assert.equal(pdfPages(pdf(body, [])), 1, body);
  }
});

test('a crafted cross-reference chain stays quick', () => {
  const started = performance.now();
  assert.equal(pdfPages(pdf(quoted, [])), 0);
  const many = Array.from({ length: 60000 }, (_, i) => `/Prev ${i}`).join(' ');
  assert.equal(pdfPages(pdf(quoted, [table(many)])), 0);
  pdfPages(pdf(quoted + 'trailer <<\n'.repeat(100000)));
  pdfPages(pdf(quoted, ['xref ' + '1 0 obj <<'.repeat(100000) + ' trailer']));
  // 2,000 sections that all run to the same end
  const nested = '1 0 obj '.repeat(2000), base = pdf(quoted, []).length;
  const dict = `<<${Array.from({ length: 2000 }, (_, i) => `/Prev ${base + i * 8}`).join('')}${' '.repeat(2e6)}>>`;
  assert.equal(pdfPages(Buffer.from(pdf(quoted, []).toString('latin1') + nested + dict + `\nstartxref\n${base + 15992}\n`, 'latin1')), 0);
  assert.ok(performance.now() - started < 5000);
});
