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
