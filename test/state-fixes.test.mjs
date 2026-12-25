// [fork] Exercise startup and usage reporting without starting a room or calling providers.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { Store } from '../lib/store.mjs';
import { UsageMonitor } from '../lib/usage.mjs';
afterEach(assertNoBlockedCalls);

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'state-fixes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  return root;
}

const backups = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt-'));

for (const [kind, raw] of [
  ['truncated JSON', '{"seen":'], ['an empty file', ''], ['a BOM', '\uFEFF{}'], ['null', 'null'],
  ['an array', '[]'], ['a number', '42'], ['a string', '"text"'], ['a boolean', 'false'],
]) {
  test(`Store preserves the original bytes of state.json containing ${kind} across saves`, (t) => {
    const root = home(t);
    const bytes = Buffer.from(raw);
    fs.writeFileSync(path.join(root, 'data', 'state.json'), bytes);
    const warn = t.mock.method(console, 'warn', () => {});
    const store = new Store(root);
    assert.deepEqual(store.state, {});
    assert.equal(fs.existsSync(store.stateFile), false);
    const names = backups(store.dataDir);
    assert.equal(names.length, 1);
    assert.doesNotMatch(names[0], /:/);
    const backup = path.join(store.dataDir, names[0]);
    assert.deepEqual(fs.readFileSync(backup), bytes);
    assert.ok(warn.mock.calls.some((c) => c.arguments.join(' ').includes(backup)));
    store.state.seen = { gpt: 7 };
    store.saveState();
    assert.deepEqual(new Store(root).state, store.state);
    assert.deepEqual(fs.readFileSync(backup), bytes);
  });
}

test('Store keeps both damaged files when their timestamps coincide', (t) => {
  const root = home(t);
  const dir = path.join(root, 'data');
  t.mock.method(Date, 'now', () => 1700000000000);
  t.mock.method(console, 'warn', () => {});
  for (const raw of ['first', 'second']) {
    fs.writeFileSync(path.join(dir, 'state.json'), raw);
    new Store(root);
  }
  assert.deepEqual(backups(dir).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).sort(), ['first', 'second']);
});

test('Store propagates a failed rename and leaves the damaged original in place', (t) => {
  const root = home(t);
  const file = path.join(root, 'data', 'state.json');
  fs.writeFileSync(file, '{"seen":');
  const error = new Error('rename failed');
  t.mock.method(fs, 'renameSync', () => { throw error; });
  assert.throws(() => new Store(root), (e) => e === error);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"seen":');
  assert.deepEqual(backups(path.dirname(file)), []);
});

test('R29: Store propagates a failed backup reservation and leaves the damaged original in place', (t) => {
  const root = home(t);
  const file = path.join(root, 'data', 'state.json');
  fs.writeFileSync(file, '{"seen":');
  const write = fs.writeFileSync;
  for (const code of ['EACCES', 'ENOSPC', 'ENAMETOOLONG']) {
    let tries = 0;
    const mock = t.mock.method(fs, 'writeFileSync', (to, data, options) => {
      if (options?.flag !== 'wx') return write(to, data, options);
      if (++tries > 3) return write(to, data, options);
      throw Object.assign(new Error(code), { code });
    });
    assert.throws(() => new Store(root), { code });
    mock.mock.restore();
    assert.equal(tries, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"seen":');
    assert.deepEqual(backups(path.dirname(file)), []);
  }
});

test('Store leaves missing and valid state files alone', (t) => {
  const root = home(t);
  const store = new Store(root);
  assert.deepEqual(store.state, {});
  assert.equal(fs.existsSync(store.stateFile), false);
  const raw = ' { "seen": { "gpt": 7 } }\n';
  fs.writeFileSync(store.stateFile, raw);
  assert.deepEqual(new Store(root).state, { seen: { gpt: 7 } });
  assert.equal(fs.readFileSync(store.stateFile, 'utf8'), raw);
  assert.deepEqual(backups(store.dataDir), []);
});

// [fork] A cached credit change can span more time than the gap between polls.
test('UsageMonitor omits delta30 only for credit and keeps its series', (t) => {
  const now = 3600000;
  t.mock.method(Date, 'now', () => now);
  const usage = new UsageMonitor(home(t), {});
  const ids = Object.keys(usage.hist); // [fork] R31: every member, not just one
  assert.deepEqual([...ids].sort(), ['claude', 'gemini', 'gpt', 'grok']);
  for (const id of ids) {
    usage.hist[id] = [{ at: now - 60000, w: { credit: 20, week: 10 } }, { at: now, w: { credit: 25, week: 12 } }];
    usage.latest[id] = { windows: [{ id: 'credit', usedPct: 25 }, { id: 'week', usedPct: 12 }] };
  }
  for (const id of ids) {
    const [credit, week] = usage.view()[id].windows;
    assert.equal(Object.hasOwn(credit, 'delta30'), false, id);
    assert.deepEqual(credit.series, [[now - 60000, 20], [now, 25]]);
    assert.equal(week.delta30.pct, 2);
  }
});

// [fork] Render the actual usage line with the page dictionary and a minimal DOM.
const webI18n = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8').replace(/^export /gm, '');
const { DICT, t } = runInNewContext(`${webI18n}\n({ DICT, t })`, { document: { documentElement: { lang: 'ko' } } });

test('The usage line shows total credit used and keeps the pending message for a null weekly delta', () => {
  const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const helpers = app.slice(app.indexOf('const LEVEL_LABEL'), app.indexOf('function untilLabel'));
  const block = app.slice(app.indexOf('function windowBlock('), app.indexOf('function sparkline('));
  const windowBlock = runInNewContext(`${helpers}\n${block}\nwindowBlock`, {
    t, esc: String, sparkline() {},
    el: (_, cls, innerHTML) => ({
      cls, innerHTML, children: [], append(...nodes) { this.children.push(...nodes); },
      parts: {}, querySelector(sel) { return this.parts[sel] ??= {}; }, setAttribute() {},
    }),
  });
  const stat = (w) => windowBlock({ usedPct: 25, remainingPct: 75, ...w }).children.find((n) => n.cls === 'u-stats').children[0];
  const line = (w) => stat(w).textContent ?? stat(w).innerHTML;
  assert.equal(line({ id: 'credit' }), '사용 25%');
  assert.equal(line({ id: 'week' }), '사용 25%');
  assert.equal(line({ id: 'week', delta30: null }), t('usage.recentPending'));
  assert.equal(line({ id: 'week', delta30: { coveredMs: 1800000, pct: 2 } }), t('usage.recentUsed'));
  for (const [pct, shown] of [[2, '2%'], [2.25, '2.3%'], [0, '0%']]) { // [fork] R31: the number itself
    assert.equal(stat({ id: 'week', delta30: { coveredMs: 1800000, pct } }).parts.b.textContent, t('usage.pp', { pct: shown }));
  }
});

// [fork] Photo handling depends on room state and each member's capabilities.
for (const [lang, transfer, description] of [
  ['ko', /사진.*API로 전송될 수/, /사진.*멤버.*설명/],
  ['en', /photos? may be sent to an API/i, /members.*photo.*description/i],
  ['ja', /写真.*APIに送信されることがあります/, /写真.*メンバー.*説明/],
]) {
  test(`The room-off toast warns that photos may be sent to an API in ${lang}`, () => {
    assert.match(DICT[lang]['toast.roomOff'], transfer);
  });
  test(`The photo description refers to members by capability in ${lang}`, () => {
    const title = DICT[lang]['desc.title'];
    assert.doesNotMatch(title, /Grok|Gemini|Claude|GPT/i);
    assert.match(title, description);
  });
}
