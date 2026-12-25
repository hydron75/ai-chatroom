// [fork] Build World history, undo, safe saving and the over-60 notice (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { World } from '../lib/world.mjs';
import { setLang } from '../lib/i18n.mjs';

setLang('ko');
const IDS = ['claude', 'gpt', 'grok', 'gemini'];
function home() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'world-'));
  fs.mkdirSync(path.join(d, 'data'));
  return d;
}
function turn(w, by, build, def) {
  w.begin(by);
  if (def) w.define(def, by);
  const r = w.apply(build || [], by);
  return { ...r, batch: w.commit() };
}
const at = (x, y, z) => ({ op: 'place', at: [x, y, z], block: 'glass' });
const DEF = { name: 'moss', pixels: Array(8).fill('aaaaaaaa'), colors: { a: '#112233' } };

test('undo restores the batch but keeps the cell someone changed later', () => {
  const w = new World(home(), IDS);
  turn(w, 'claude', [{ op: 'fill', from: [0, 5, 0], to: [19, 5, 0], block: 'brick' }]);
  turn(w, 'gpt', [at(3, 5, 0)]);
  const r = w.undo('claude');
  assert.equal(r.changes.length, 19);
  assert.deepEqual([...w.blocks], [['3,5,0', 'glass']]);
  assert.match(r.text, /19곳 복구.*1곳은 건너뜀.*\(3,5,0\)/);
  assert.throws(() => w.undo('claude'), /이미/);
  assert.throws(() => w.undo('grok'), /없어/);
});

test('a cell rewritten later with the same value still counts as changed later', () => {
  const w = new World(home(), IDS);
  turn(w, 'claude', [at(1, 1, 1)]);
  turn(w, 'gpt', [{ op: 'remove', at: [1, 1, 1] }]);
  turn(w, 'gpt', [at(1, 1, 1)]);
  assert.equal(w.undo('claude').changes.length, 0);
  assert.equal(w.blocks.get('1,1,1'), 'glass');
  assert.throws(() => w.undo('user', 999), /없어/);
});

test('the owner can undo newest to oldest, over overlapping cells', () => {
  const w = new World(home(), IDS);
  const a = turn(w, 'claude', [{ op: 'place', at: [1, 1, 1], block: 'brick' }]).batch;
  const b = turn(w, 'gpt', [at(1, 1, 1)]).batch;
  w.undo('user', b.seq);
  assert.equal(w.blocks.get('1,1,1'), 'brick');
  w.undo('user', a.seq);
  assert.equal(w.blocks.size, 0);
  assert.deepEqual(w.recentBuilds(9).map((x) => [x.seq, x.by, x.undone]), [[b.seq, 'gpt', true], [a.seq, 'claude', true]]);
});

test('spots an undo skipped can be undone once the build on top is gone', () => {
  const w = new World(home(), IDS);
  const a = turn(w, 'claude', [{ op: 'fill', from: [0, 1, 0], to: [2, 1, 0], block: 'brick' }]).batch;
  const b = turn(w, 'gpt', [at(1, 1, 0)]).batch;
  assert.equal(w.undo('user', a.seq).changes.length, 2);
  assert.throws(() => w.undo('user', a.seq), /이미/);
  w.undo('user', b.seq);
  const rest = w.undo('user', a.seq);
  assert.equal(rest.changes.length, 1);
  assert.doesNotMatch(rest.text, /건너뜀/);
  assert.equal(w.blocks.size, 0);
});

test('shapes, signs and member-made blocks come back; a new block still in use stays', () => {
  const w = new World(home(), IDS);
  turn(w, 'claude', [{ op: 'place', at: [2, 1, 2], block: 'brick', shape: 'stair', facing: 'e' }, { op: 'sign', at: [2, 1, 2], text: '원래' }], DEF);
  const { by, text } = w.signs['2,1,2'];
  turn(w, 'gpt', [{ op: 'remove', at: [2, 1, 2] }, { op: 'place', at: [4, 1, 4], block: 'moss' }], { ...DEF, colors: { a: '#ffffff' } });
  assert.equal(w.signs['2,1,2'], undefined);
  w.undo('gpt');
  assert.equal(w.blocks.get('2,1,2'), 'brick/stair/e');
  assert.deepEqual([w.signs['2,1,2'].by, w.signs['2,1,2'].text], [by, text]);
  assert.equal(w.custom.moss.colors.a, '#112233');
  turn(w, 'grok', [{ op: 'place', at: [9, 1, 9], block: 'moss' }]);
  assert.match(w.undo('claude').text, /moss/);
  assert.ok(w.custom.moss);
});

test('history and world survive a restart, a cut-off history line and a damaged world.json', () => {
  const d = home();
  const w = new World(d, IDS);
  turn(w, 'claude', [at(1, 1, 1)]);
  w.flush();
  assert.equal(fs.existsSync(path.join(d, 'data', 'world.json.tmp')), false);
  const hist = path.join(d, 'data', 'world-history.jsonl');
  fs.appendFileSync(hist, '{"seq":2,"by":"gp');
  const w2 = new World(d, IDS);
  turn(w2, 'gpt', [at(2, 1, 1)]);
  assert.equal(fs.readFileSync(hist, 'utf8').trim().split('\n').length, 2);
  w2.undo('claude');
  assert.deepEqual([...w2.blocks.keys()], ['2,1,1']);
  w2.flush();

  fs.writeFileSync(path.join(d, 'data', 'world.json'), '{"blocks":{"1,1');
  const w3 = new World(d, IDS);
  assert.equal(w3.blocks.size, 0);
  const kept = fs.readdirSync(path.join(d, 'data')).filter((f) => f.startsWith('world.broken-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(d, 'data', kept[0]), 'utf8'), '{"blocks":{"1,1');
  // history says "glass" was put there, the world no longer has it: nothing to take back
  assert.equal(w3.undo('gpt').changes.length, 0);
});

test('operations past 60 are reported, and results say new / replaced / removed / unchanged', () => {
  const w = new World(home(), IDS);
  const r = turn(w, 'claude', Array.from({ length: 65 }, (_, i) => at(i % 48, 1 + Math.floor(i / 48), 0)));
  assert.equal(r.changes.length, 60);
  assert.match(r.notes[0], /60개.*5개/);
  turn(w, 'gpt', [{ op: 'fill', from: [0, 1, 0], to: [1, 1, 1], block: 'brick' }, at(5, 1, 0), { op: 'remove', at: [6, 1, 0] }]);
  assert.match(w.log.at(-1).text, /^2칸 새로 놓음, 2칸 덮어씀, 1칸 지움, 1칸 그대로 \(/);
});

test('a build and an undo are on disk at once; a failed save neither throws nor loses the world', () => {
  const d = home();
  const w = new World(d, IDS);
  turn(w, 'claude', [at(1, 1, 1)]);
  assert.equal(new World(d, IDS).blocks.size, 1);
  w.undo('claude');
  assert.equal(new World(d, IDS).blocks.size, 0);
  const write = w.write;
  w.write = () => { throw new Error('EBUSY'); };
  turn(w, 'claude', [at(2, 1, 1)]);
  w.write = write;
  w.flush();
  assert.equal(new World(d, IDS).blocks.size, 1);
});

test('undo never brings back a block whose definition is gone', () => {
  const w = new World(home(), IDS);
  turn(w, 'claude', [{ op: 'place', at: [1, 1, 1], block: 'moss' }], DEF);
  const b = turn(w, 'gpt', [{ op: 'place', at: [1, 1, 1], block: 'brick' }]).batch;
  w.undo('claude');
  assert.equal(w.custom.moss, undefined);
  w.undo('user', b.seq);
  assert.equal(w.blocks.get('1,1,1'), 'brick');
});

test('a build that changes nothing says so, and the history file stays bounded', () => {
  const d = home();
  const w = new World(d, IDS);
  turn(w, 'claude', [at(1, 1, 1)]);
  assert.deepEqual(turn(w, 'gpt', [at(1, 1, 1)]).notes, ['1칸 그대로']);
  for (let i = 0; i < 700; i++) turn(w, 'gpt', [{ op: 'place', at: [2, 1, 2], block: i % 2 ? 'brick' : 'stone' }]);
  assert.ok(fs.readFileSync(path.join(d, 'data', 'world-history.jsonl'), 'utf8').split('\n').length < 610);
});

test('undo goes back to the cell before the turn, not to a step inside it', () => {
  const dir = home();
  const w = new World(dir, IDS);
  const place = (block) => ({ op: 'place', at: [1, 1, 1], block });
  turn(w, 'claude', [place('stone')]);
  turn(w, 'gpt', [place('brick'), place('glass')]);
  w.flush();
  const again = new World(dir, IDS);
  assert.equal(again.undo('gpt').changes.length, 1);
  again.flush();
  assert.equal(new World(dir, IDS).blocks.get('1,1,1'), 'stone');
});
