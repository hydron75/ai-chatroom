// [fork] Usage polling gate (lib/usage-gate.mjs). Pure function, no CLI or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
