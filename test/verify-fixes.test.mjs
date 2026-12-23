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
  assert.deepEqual(parseAction('```\n' + limit + '\n```'), { action: 'say', messages: [limit], plain: true });
  assert.equal(parseAction('```\n' + limit + 'a\n```'), null);
});
