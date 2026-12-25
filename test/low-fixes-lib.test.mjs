// [fork] Offline regressions for K044, K045, K048, K062, K063, K096 and K108.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { assertNoBlockedCalls, json } from '../test-support/gemini-offline-guard.mjs';
import { PNG } from '../test-support/gemini-fixtures.mjs';
import { Store } from '../lib/store.mjs';
import { Reminders } from '../lib/reminders.mjs';
import { buildTurn } from '../lib/prompt.mjs';
import { World } from '../lib/world.mjs';
import { WorldHistory } from '../lib/world-history.mjs';
import { pdfPages } from '../lib/pdf.mjs';
import { UsageMonitor } from '../lib/usage.mjs';
import { geminiImage } from '../lib/gemini-api.mjs';
afterEach(assertNoBlockedCalls);

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'low-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'data'));
  return dir;
}

test('K044: metadata failure leaves append and delete successful, next save includes both', (t) => {
  const s = new Store(home(t));
  const warn = t.mock.method(console, 'warn', () => {});
  s.applyFileOp({ op: 'write', path: 'a.md', content: 'one' }, 'gpt');
  s.applyFileOp({ op: 'write', path: 'b.md' }, 'gpt');
  const file = s.metaFile;
  s.metaFile = s.dataDir; // cannot write a file over a directory
  assert.equal(s.applyFileOp({ op: 'append', path: 'a.md', content: 'two' }, 'claude').op, 'append');
  assert.equal(s.applyFileOp({ op: 'delete', path: 'b.md' }, 'gpt').op, 'delete');
  assert.equal(warn.mock.callCount(), 2);
  assert.throws(() => s.applyFileOp({ op: 'delete', path: 'b.md' }, 'gpt'));
  s.metaFile = file;
  s.touchMeta('c.png', 'gpt', true);
  const again = new Store(s.root);
  assert.equal(again.readFile('a.md').text, 'one\ntwo');
  assert.equal(again.meta['a.md'].by, 'claude');
  assert.equal(again.meta['b.md'], undefined);
});

test('K045: numeric reminder text survives prompt building including zero', (t) => {
  const root = home(t);
  const list = [42, 0].map((text, i) => ({ id: i + 1, by: 'gpt', at: 1000, text }));
  fs.writeFileSync(path.join(root, 'data', 'reminders.json'), JSON.stringify({ next: 3, list }));
  const reminders = new Reminders(root).list;
  const turn = buildTurn('gpt', { store: new Store(root), cfg: {}, agent: { seen: 0 }, reminders });
  assert.match(turn, /· 42/);
  assert.deepEqual(reminders.map((r) => r.text), ['42', '0']);
});

test('K045: skip damaged entries, warn and keep the original alongside surviving reminders', (t) => {
  const root = home(t);
  const data = path.join(root, 'data');
  const good = { id: 1, by: 'gpt', at: 1000, text: 'stay' };
  const bad = [{ text: {} }, { text: false }, { text: ' ' }, { at: 'soon' }, { at: 1e20 },
    { id: 0 }, { id: '1' }, { by: 3 }, { by: ' ' }].map((v) => ({ ...good, ...v }));
  const raw = JSON.stringify({ next: 3, list: [good, null, 1, ...bad, { ...good, id: 2 }] });
  fs.writeFileSync(path.join(data, 'reminders.json'), raw);
  const warn = t.mock.method(console, 'warn', () => {});
  const r = new Reminders(root);
  assert.deepEqual(r.list, [good, { ...good, id: 2 }]);
  assert.ok(warn.mock.callCount());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'reminders.json'), 'utf8')).list, [good, { ...good, id: 2 }]); // [fork] N56: saved at start
  r.cancel(1);
  assert.deepEqual(new Reminders(root).list, [{ ...good, id: 2 }]);
  const copy = fs.readdirSync(data).find((f) => f.startsWith('reminders.broken-'));
  assert.equal(fs.readFileSync(path.join(data, copy), 'utf8'), raw);
  assert.equal(fs.readdirSync(data).filter((f) => f.startsWith('reminders.broken-')).length, 1, 'one copy, not one per start');
});

test('K045: a next number at or below an existing ID never hands out an unusable or used one', (t) => {
  const root = home(t);
  const file = path.join(root, 'data', 'reminders.json');
  fs.writeFileSync(file, JSON.stringify({ next: 0, list: [] }));
  assert.equal(new Reminders(root).next, 1);
  fs.writeFileSync(file, JSON.stringify({ next: 2, list: [{ id: 5, by: 'gpt', at: 1000, text: 'x' }] }));
  assert.equal(new Reminders(root).next, 6);
});

test('K116: state.json is replaced whole, and an unreadable one is not taken for a new room', (t) => {
  const root = home(t);
  const s = new Store(root);
  const file = path.join(root, 'data', 'state.json');
  s.state = { seen: { gpt: 7 } };
  s.saveState();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (f, data) => { write(f, String(data).slice(0, 5)); throw new Error('disk full'); });
  s.state.seen.gpt = 8;
  assert.throws(() => s.saveState(), /disk full/);
  t.mock.restoreAll();
  assert.equal(new Store(root).state.seen.gpt, 7);
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (f, ...a) => {
    if (f === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return readFile(f, ...a);
  });
  assert.throws(() => new Store(root), /busy/);
});

// [fork] Apply the state recovery rules to Workspace metadata too.
test('invalid workspace metadata is backed up and reported by file name', (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (msg) => warnings.push(msg));
  for (const raw of ['null', '[]', '42', '{']) {
    const s = new Store(home(t));
    fs.writeFileSync(s.abs('file.md'), 'keep');
    fs.writeFileSync(s.metaFile, raw);
    const again = new Store(s.root);
    assert.equal(again.listFiles()[0].by, null);
    assert.deepEqual(again.meta, {});
    assert.equal(fs.existsSync(s.metaFile), false);
    const backup = fs.readdirSync(s.dataDir).find((f) => /^workspace-meta\.json\.corrupt-\d+$/.test(f));
    assert.equal(fs.readFileSync(path.join(s.dataDir, backup), 'utf8'), raw);
    assert.match(warnings.pop(), /invalid workspace-meta\.json moved to/);
    assert.equal(warnings.length, 0);
  }
});

test('bad workspace entries can be listed and updated without losing other authors', (t) => {
  const s = new Store(home(t));
  const entries = { 'a.md': null, 'b.md': 1, 'c.md': [], 'd.md': 'bad' };
  for (const name of Object.keys(entries)) fs.writeFileSync(s.abs(name), 'keep');
  fs.writeFileSync(s.metaFile, JSON.stringify({ ...entries, 'good.md': { by: 'claude' } }));
  const again = new Store(s.root);
  for (const f of again.listFiles()) {
    assert.equal(f.by, null);
    again.touchMeta(f.path, 'gpt', false);
  }
  const saved = new Store(s.root);
  assert.equal(saved.meta['good.md'].by, 'claude');
  for (const name of Object.keys(entries)) assert.equal(saved.meta[name].createdBy, 'gpt');
});

test('K062: malformed build items cost only their line and keep their seq reserved', (t) => {
  const root = home(t);
  const data = path.join(root, 'data');
  fs.writeFileSync(path.join(data, 'world.json'), JSON.stringify({ blocks: { '1,1,1': 'stone' } }));
  const items = [[['b', '1,1,1', null, 'stone']], [null], [['s', '2,1,1'], {}], [['d', 3]], [['x', 'key']], ['bad'], null];
  const lines = items.map((list, i) => JSON.stringify({ seq: i + 1, by: 'gpt', items: list }));
  fs.writeFileSync(path.join(data, 'world-history.jsonl'), lines.join('\n') + '\n');
  const w = new World(root, []);
  assert.deepEqual(w.recentBuilds(10).map((b) => b.seq), [1]);
  const again = new World(root, []);
  assert.equal(again.undo('gpt').changes.length, 1);
  assert.equal(again.history.seq, items.length + 1);
  assert.equal(again.blocks.size, 0);
});

test('K062: a last line missing only its newline survives the next build', (t) => {
  const file = path.join(home(t), 'h.jsonl');
  fs.writeFileSync(file, JSON.stringify({ seq: 1, by: 'gpt', items: [] }));
  new WorldHistory(file).add({ by: 'gpt', items: [] });
  assert.deepEqual(new WorldHistory(file).batches.map((b) => b.seq), [1, 2]);
});

test('K063: an unreadable history stops loading instead of starting again at one', (t) => {
  const root = home(t);
  const history = path.join(root, 'data', 'world-history.jsonl');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === history) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(file, ...args);
  });
  assert.throws(() => new World(root, []), { code: 'EBUSY' });
});

function place(w, block) {
  w.begin('gpt');
  w.apply([{ op: 'place', at: [1, 1, 1], block }], 'gpt');
  return w.commit().seq;
}

test('K062: a lost world save discards later builds and undos without reusing their numbers', (t) => {
  const root = home(t);
  const w = new World(root, []);
  assert.equal(place(w, 'stone'), 1);
  assert.equal(place(w, 'brick'), 2);
  t.mock.method(console, 'error', () => {});
  t.mock.method(w, 'write', () => { throw new Error('busy'); });
  w.undo('gpt');
  assert.equal(place(w, 'glass'), 4);
  clearTimeout(w.saveTimer); // crash before retry
  fs.mkdirSync(w.file + '.tmp'); // the snapshot is still unwritable during recovery
  const restored = new World(root, []);
  clearTimeout(restored.saveTimer);
  assert.deepEqual(restored.recentBuilds(5).map((b) => [b.seq, b.undone]), [[2, false], [1, false]]);
  assert.equal(restored.blocks.get('1,1,1'), 'brick');
  fs.rmdirSync(w.file + '.tmp');
  const again = new World(root, []);
  assert.equal(place(again, 'glass'), 5);
  again.undo('gpt', 5);
  const next = new World(root, []);
  next.undo('gpt', 2);
  assert.equal(next.blocks.get('1,1,1'), 'stone');
  assert.equal(JSON.parse(fs.readFileSync(next.file, 'utf8')).historySeq, 7);
});

test('K062: a saved world ahead of the log reserves missing numbers, older and broken worlds keep history', (t) => {
  const root = home(t);
  const w = new World(root, []);
  place(w, 'stone');
  const saved = JSON.parse(fs.readFileSync(w.file, 'utf8'));
  fs.writeFileSync(w.file, JSON.stringify({ ...saved, historySeq: 12 }));
  assert.equal(place(new World(root, []), 'brick'), 13);
  fs.writeFileSync(w.file, JSON.stringify({ blocks: saved.blocks }));
  assert.equal(new World(root, []).history.batches.length, 2);
  t.mock.method(console, 'error', () => {});
  fs.writeFileSync(w.file, '{"historySeq":0,"blocks":null}');
  assert.equal(new World(root, []).history.batches.length, 2);
});

for (const retry of ['add', 'flush', 'timer']) {
  test('K062: a partial append is repaired once by the next ' + retry, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'error', () => {});
    const root = home(t);
    const w = new World(root, []);
    place(w, 'stone');
    const file = w.history.file;
    const append = fs.appendFileSync;
    const fail = t.mock.method(fs, 'appendFileSync', (f, data) => {
      append(f, data.slice(0, 5));
      throw new Error('short write');
    });
    fs.mkdirSync(file + '.tmp'); // block the immediate rewrite too
    place(w, 'brick');
    fail.mock.restore();
    fs.rmdirSync(file + '.tmp');
    if (retry === 'add') place(w, 'glass');
    if (retry === 'flush') w.flush(); // shutdown
    if (retry === 'timer') t.mock.timers.tick(5000);
    const batches = fs.readFileSync(file, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
    assert.deepEqual(batches.map((b) => b.seq), retry === 'add' ? [1, 2, 3] : [1, 2]);
    const loaded = new World(root, []);
    loaded.undo('gpt');
    assert.equal(loaded.blocks.get('1,1,1'), retry === 'add' ? 'brick' : 'stone');
  });
}

// [fork] K048: offsets in an object stream are relative to the first member's body.
const pdf = (...parts) => Buffer.from('%PDF-1.7\n' + parts.join('\n'), 'latin1');
const obj = (id, body) => `${id} 0 obj\n${body}\nendobj`;
const page = '<</Type/Page>>';
const catalog = obj(1, '<</Type /Catalog /Pages 2 0 R>>');
const tree = (kids) => obj(2, `<</Type/Pages /Kids [${kids}] /Count 2>>`);
function packed(entries, filter = 'FlateDecode') {
  let index = '', body = '';
  for (const [id, value] of entries) {
    index += `${id} ${body.length} `;
    body += value + '\n';
  }
  const bytes = zlib.deflateSync(index + body).toString('latin1');
  return obj(10, `<</Type/ObjStm /N ${entries.length} /First ${index.length} /Filter /${filter} /Length ${bytes.length}>>\nstream\n${bytes}\nendstream`);
}

test('K048: latest catalog and nested Kids exclude removed and superseded pages', () => {
  const file = pdf(catalog, tree('3 0 R 4 0 R'), obj(3, page), obj(4, page), 'trailer <</Root 1 0 R>>',
    tree('5 0 R'), obj(5, '<</Type /Pages /Kids[4 0 R] /Count 1>>'), obj(4, page),
    obj(7, '<</Type /Catalog /Pages 8 0 R>>'), obj(8, '<</Type /Pages /Kids [3 0 R 4 0 R]>>'),
    'trailer <</Root 1 0 R>>');
  assert.equal(pdfPages(file), 1);
});

test('K048: plain objects and compressed members replace each other in file order', () => {
  const stream = packed([[3, page], [4, '<<>>'], [5, page]]);
  assert.equal(pdfPages(pdf(obj(3, page), obj(4, page), stream, obj(5, '<<>>'))), 1);
  assert.equal(pdfPages(pdf(obj(3, page), obj(4, page), obj(5, '<<>>'), stream)), 2);
});

test('K048: follow an indirect Kids array from a cross-reference stream root', () => {
  const xref = obj(8, '<</Type/XRef /Root 1 0 R /Length 0>>\nstream\n\nendstream');
  assert.equal(pdfPages(pdf(catalog, obj(2, '<</Type/Pages /Kids 5 0 R>>'), obj(5, '[3 0 R]'),
    obj(3, page), obj(4, page), obj(7, '<</Type/Catalog /Pages 6 0 R>>'), xref)), 1);
});

test('K048: tiny corrupt Flate streams cannot exhaust the room with repeated inflate calls', () => {
  const tiny = obj(9, '<</Type/ObjStm /N 1 /First 4 /Filter/FlateDecode>>\nstream\nbad\nendstream') + '\n';
  const file = pdf(obj(3, page), tiny.repeat(Math.floor((10 * 1024 * 1024 - 100) / tiny.length)));
  assert.equal(runInNewContext('pdfPages(file)', { pdfPages, file }, { timeout: 1000 }), 0);
});

test('K048: an unsupported stream matters only when the current tree cannot be resolved', () => {
  const unknown = packed([[4, page]], 'LZWDecode');
  assert.equal(pdfPages(pdf(catalog, tree('3 0 R 4 0 R'), obj(3, page), unknown)), 0);
  assert.equal(pdfPages(pdf(obj(3, page), unknown)), 0);
  assert.equal(pdfPages(pdf(catalog, tree('3 0 R'), obj(3, page), obj(6, page), unknown)), 1);
  assert.equal(pdfPages(pdf(packed([[1, '<</Type/Catalog/Pages 2 0 R>>'], [2, '<</Type/Pages/Kids[3 0 R]>>']]),
    obj(3, page), obj(6, page), unknown, 'trailer <</Root 1 0 R>>')), 1);
});

test('K048: names inside comments and strings are not page types or kids', () => {
  const kids = '3 0 R % old: 9 0 R\n 4 0 R';
  const file = pdf(catalog, obj(2, `% /Type /Page\n<</Note (100% /Type /Page) /Type/Pages /Kids [${kids}]>>`), obj(3, page), obj(4, page), obj(6, page));
  assert.equal(pdfPages(file), 2);
});

test('K048: cyclic tree falls back to latest pages and long digit runs stay bounded', () => {
  const file = pdf(catalog, tree('2 0 R 3 0 R'), obj(3, page), obj(3, page), '9'.repeat(10 * 1024 * 1024 - 1024));
  assert.equal(runInNewContext('pdfPages(file)', { pdfPages, file }, { timeout: 2000 }), 1);
});

const minute = 60000;
function usage(t, samples) {
  const u = new UsageMonitor(home(t), {});
  u.hist.gpt = samples.map(([at, pct]) => ({ at: at * minute, w: { credit: pct, week: pct } }));
  return (key = 'week') => u.delta('gpt', key, 30 * minute, 60 * minute);
}

test('K096: old baseline and gaps inside the window contribute neither time nor increases', (t) => {
  const delta = usage(t, [[1, 1], [32, 20], [34, 21], [58, 40], [60, 42]]);
  assert.deepEqual(delta(), { pct: 3, coveredMs: 4 * minute, partial: true });
  assert.deepEqual(usage(t, [[29, 1], [39, 2], [49, 3], [59, 4], [60, 5]])(),
    { pct: 4, coveredMs: 30 * minute, partial: false });
});

test('K096: an increase that ended exactly when the window starts is outside it', (t) => {
  assert.equal(usage(t, [[20, 0], [30, 77], [40, 77], [50, 77], [60, 77]])().pct, 0);
});

test('K096: a top-up adds zero, a quota reset starts at the new usage', (t) => {
  const delta = usage(t, [[56, 50], [58, 20], [60, 23]]);
  assert.equal(delta('credit').pct, 3);
  assert.equal(delta('week').pct, 23);
});

test('K096: no samples in the window means pending', (t) => {
  assert.equal(usage(t, [[25, 10], [29, 20]])(), null);
});

test('K108: Vertex refuses a signature-only PNG or a missing required chunk without saving', async (t) => {
  const outDir = home(t);
  const vertex = { project: 'p', getToken: async () => 'FAKE_TOKEN' };
  const signature = PNG.subarray(0, 8);
  const chunks = [
    Buffer.concat([signature, Buffer.alloc(16)]),
    Buffer.concat([signature, PNG.subarray(33)]),
    Buffer.concat([PNG.subarray(0, 33), PNG.subarray(-12)]),
    PNG.subarray(0, -12),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    const inlineData = { mimeType: 'image/png', data: chunks.shift().toString('base64') };
    return json({ candidates: [{ content: { parts: [{ inlineData }] } }] });
  });
  while (chunks.length) {
    const r = await geminiImage({ vertex, prompt: 'P', outDir });
    assert.equal(r.ok, false);
    assert.match(r.detail, /not a valid png/);
  }
  assert.deepEqual(fs.readdirSync(outDir), ['data']);
});

test('N28: a metadata write cut off halfway keeps every author after a restart', (t) => {
  const s = new Store(home(t));
  s.applyFileOp({ op: 'write', path: 'a.md', content: 'one' }, 'gpt');
  t.mock.method(console, 'warn', () => {});
  const write = fs.writeFileSync;
  const cut = t.mock.method(fs, 'writeFileSync', (file, data, ...rest) => {
    if (!String(file).includes('workspace-meta')) return write(file, data, ...rest);
    write(file, String(data).slice(0, 10));
    throw new Error('disk full');
  });
  assert.equal(s.applyFileOp({ op: 'write', path: 'b.md', content: 'two' }, 'claude').op, 'create');
  cut.mock.restore();
  assert.equal(new Store(s.root).listFiles().find((f) => f.path === 'a.md').by, 'gpt');
  s.touchMeta('b.md', 'claude', true);
  assert.equal(new Store(s.root).listFiles().find((f) => f.path === 'b.md').by, 'claude');
});

test('N41: a full workspace refuses new files by write or append and still changes existing ones', (t) => {
  const s = new Store(home(t));
  for (let i = 0; i < 300; i++) fs.writeFileSync(s.abs(`${i}.md`), 'old');
  for (const op of ['write', 'append']) assert.throws(() => s.applyFileOp({ op, path: 'new.md', content: 'x' }, 'gpt'));
  assert.equal(s.listFiles().length, 300);
  s.applyFileOp({ op: 'append', path: '0.md', content: 'more' }, 'gpt');
  s.applyFileOp({ op: 'edit', path: '1.md', find: 'old', replace: 'new' }, 'gpt');
  s.applyFileOp({ op: 'write', path: '2.md', content: 'new' }, 'gpt');
  assert.deepEqual([0, 1, 2].map((i) => s.readFile(`${i}.md`).text), ['old\nmore', 'new', 'new']);
});

test('workspace paths cannot leave the workspace', () => {
  const safe = Store.prototype.safeRel;
  for (const p of ['../sample.md', 'folder/../../sample.md', '..\\sample.md', 'folder\\..\\..\\sample.md', '/../sample.md']) assert.throws(() => safe(p), undefined, p);
  assert.equal(safe('folder/sample.md'), 'folder/sample.md');
  assert.equal(safe('folder/../sample.md'), 'sample.md');
});

test('file work cannot write text into a picture', (t) => {
  const s = new Store(home(t));
  fs.mkdirSync(s.abs('images'), { recursive: true });
  fs.writeFileSync(s.abs('images/photo.png'), PNG);
  for (const op of [{ op: 'write', content: 'x' }, { op: 'append', content: 'x' }, { op: 'edit', find: 'PNG', replace: 'x' }]) {
    assert.throws(() => s.applyFileOp({ ...op, path: 'images/photo.png' }, 'gpt'), undefined, op.op);
    assert.deepEqual(fs.readFileSync(s.abs('images/photo.png')), PNG);
  }
  assert.equal(s.applyFileOp({ op: 'delete', path: 'images/photo.png' }, 'gpt').op, 'delete');
});

// [fork] The disk copy and return value must agree at the UTF-16 boundary.
test('writeNote drops only a split leading surrogate', (t) => {
  const s = new Store(home(t));
  for (const n of [3998, 3999]) {
    const tail = '한'.repeat(n);
    const expected = n === 3998 ? '🌱' + tail : tail;
    assert.equal(s.writeNote('gpt', 'a🌱' + tail), expected);
    assert.equal(s.readNote('gpt'), expected);
  }
});

test('a full note keeps the newest lines', (t) => {
  const s = new Store(home(t));
  s.writeNote('gpt', 'a'.repeat(4000));
  s.appendNote('gpt', '약속');
  assert.equal(new Store(s.root).readNote('gpt'), 'a'.repeat(3996) + '\n약속\n');
});

test('the 60KB file limit counts bytes, not characters', (t) => {
  const s = new Store(home(t));
  const full = '가'.repeat(20480); // 61440 bytes
  assert.equal(s.applyFileOp({ op: 'write', path: 'a.md', content: full }, 'gpt').size, 61440);
  for (const op of [{ op: 'write', content: full + '가' }, { op: 'append', content: '가' }, { op: 'edit', find: '가', replace: '가가' }]) {
    assert.throws(() => s.applyFileOp({ ...op, path: 'a.md' }, 'claude'), undefined, op.op);
    assert.deepEqual([s.readFile('a.md').text === full, s.meta['a.md'].by], [true, 'gpt']);
  }
});
