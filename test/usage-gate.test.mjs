// [fork] Usage polling gate (lib/usage-gate.mjs). Pure function, no CLI or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { usagePollDue } from '../lib/usage-gate.mjs';

const base = { now: 1_000_000, polling: false, pollSec: 120, idleSec: 600 };

test('room off with no browser never polls, even when stale or never polled', () => {
  assert.equal(usagePollDue({ ...base, running: false, viewers: 0, lastPoll: 0 }), false);
  assert.equal(usagePollDue({ ...base, running: false, viewers: 0, lastPoll: base.now - 3_600_000 }), false);
});

test('room off with a browser uses the idle interval', () => {
  assert.equal(usagePollDue({ ...base, running: false, viewers: 1, lastPoll: 0 }), true);
  assert.equal(usagePollDue({ ...base, running: false, viewers: 1, lastPoll: base.now - 599_000 }), false);
  assert.equal(usagePollDue({ ...base, running: false, viewers: 2, lastPoll: base.now - 600_000 }), true);
});

test('room on polls on the active interval with or without a browser', () => {
  assert.equal(usagePollDue({ ...base, running: true, viewers: 0, lastPoll: base.now - 119_000 }), false);
  assert.equal(usagePollDue({ ...base, running: true, viewers: 0, lastPoll: base.now - 120_000 }), true);
  assert.equal(usagePollDue({ ...base, running: true, viewers: 3, lastPoll: 0 }), true);
});

test('a poll already in flight is never doubled', () => {
  assert.equal(usagePollDue({ ...base, running: true, viewers: 1, polling: true, lastPoll: 0 }), false);
});

test('room turning on switches from the idle to the active interval at once', () => {
  // Browser open, room off, last poll 200s ago: not due on the 600s idle interval...
  const idle = { ...base, viewers: 1, lastPoll: base.now - 200_000 };
  assert.equal(usagePollDue({ ...idle, running: false }), false);
  // ...but due as soon as the room is on (120s active interval).
  assert.equal(usagePollDue({ ...idle, running: true }), true);
  // With no browser, room off stays quiet; room on still uses the active interval.
  assert.equal(usagePollDue({ ...idle, viewers: 0, running: false }), false);
  assert.equal(usagePollDue({ ...idle, viewers: 0, running: true }), true);
  assert.equal(usagePollDue({ ...idle, viewers: 0, running: true, lastPoll: base.now - 119_999 }), false);
});

// server.mjs starts the room when imported, so read DEFAULT_CFG as text instead.
test('server.mjs DEFAULT_CFG keeps usagePollSec 120 and usagePollIdleSec 600', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const src = fs.readFileSync(path.join(root, 'server.mjs'), 'utf8');
  const block = src.match(/const DEFAULT_CFG = \{[\s\S]*?\n\};/);
  assert.ok(block, 'DEFAULT_CFG block not found in server.mjs');
  assert.match(block[0], /^\s*usagePollSec: 120,$/m);
  assert.match(block[0], /^\s*usagePollIdleSec: 600,$/m);
});
