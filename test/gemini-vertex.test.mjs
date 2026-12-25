// [fork] Offline tests for the Vertex AI chat path (agents.gemini.vertex). No real network or CLI.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { json, assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { abortOnSignal, tempRoot } from '../test-support/gemini-fixtures.mjs'; // [fork]
const { geminiChat, vertexToken, abortApi, withApiTag, formatUsageLog } = await import('../lib/gemini-api.mjs'); // [fork]
afterEach(assertNoBlockedCalls);

const TOKEN = 'FAKE_VERTEX_TOKEN_FOR_REGRESSION_ONLY';
const vertex = { project: 'proj-1', location: 'global', getToken: async () => TOKEN };
const URL = 'https://aiplatform.googleapis.com/v1/projects/proj-1/locations/global/publishers/google/models/gemini-4-neon:generateContent';

function mockFetch(t, response) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return response; });
  return calls;
}

test('vertex chat: generateContent on global endpoint, bearer token, mapped body and usage', async (t) => {
  const calls = mockFetch(t, json({
    candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: '{"a":1}' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 2, candidatesTokenCount: 5, thoughtsTokenCount: 3, toolUsePromptTokenCount: 1, totalTokenCount: 19 },
  }));
  const r = await geminiChat({ key: 'unused', vertex, model: 'gemini-4-neon', effort: 'medium', system: 'S', prompt: 'P', search: true });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.text, '{"a":1}');
  assert.deepEqual(r.usage, { input: 10, cached: 2, output: 5, thoughts: 3, tool: 1, total: 19, status: 'STOP' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal('x-goog-api-key' in calls[0].init.headers, false);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    contents: [{ role: 'user', parts: [{ text: 'P' }] }],
    systemInstruction: { parts: [{ text: 'S' }] },
    generationConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } },
    tools: [{ googleSearch: {} }],
  });
});

test('vertex chat: error detail never contains the token', async (t) => {
  mockFetch(t, json({ error: { code: 403, status: 'PERMISSION_DENIED', message: `bad ${TOKEN}` } }, 403));
  const r = await geminiChat({ vertex, model: 'gemini-4-neon', prompt: 'P' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /HTTP 403 PERMISSION_DENIED/);
  assert.equal(r.detail.includes(TOKEN), false);
});

// [fork] The token and fetch share the same timeout and cancellation scope.
for (const action of ['timeout', 'cancel']) {
  test(`vertex chat: ${action} ends a pending token wait before it settles`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const calls = mockFetch(t, json({}));
    const token = Promise.withResolvers();
    const pending = withApiTag('gemini', () => geminiChat({ key: 'unused', model: 'm', prompt: 'P',
      vertex: { ...vertex, getToken: () => token.promise }, timeoutMs: 2000 }));
    const cancel = action === 'cancel';
    t.mock.timers.tick(cancel ? 500 : 2000);
    if (cancel) abortApi('gemini');
    const r = await Promise.race([pending, new Promise((resolve) => setImmediate(resolve))]);
    if (cancel) token.reject(new Error('late token error'));
    else token.resolve(TOKEN);
    await new Promise(setImmediate);
    assert.equal(calls.length, 0);
    assert.ok(r, 'still waiting for the token');
    assert.equal(r.ok, false);
    assert.equal(r.ms, cancel ? 500 : 2000);
    assert.equal(r.detail, cancel ? 'cancelled' : 'timeout after 2s');
    assert.equal(cancel ? r.cancelled : r.timedOut, true);
  });
}

test('vertex chat: fetch gets only the time left and reports the full timeout', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', abortOnSignal);
  const token = Promise.withResolvers();
  const pending = geminiChat({ model: 'm', prompt: 'P', timeoutMs: 3000, vertex: { ...vertex, getToken: () => token.promise } });
  t.mock.timers.tick(2000);
  token.resolve(TOKEN);
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  const r = await pending;
  assert.deepEqual([r.ok, r.timedOut, r.ms, r.detail], [false, true, 3000, 'timeout after 3s']);
});

test('vertex chat: elapsed time includes a successful token wait', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  mockFetch(t, json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }));
  const token = Promise.withResolvers();
  const pending = geminiChat({ vertex: { ...vertex, getToken: () => token.promise }, model: 'm', prompt: 'P' });
  t.mock.timers.tick(700);
  token.resolve(TOKEN);
  const r = await pending;
  assert.equal(r.ok, true);
  assert.equal(r.ms, 700);
});

test('vertex chat: usage and log scrub the token from finishReason', async (t) => {
  mockFetch(t, json({ candidates: [{ finishReason: `bad ${TOKEN}` }] }));
  const r = await geminiChat({ vertex, model: 'm', prompt: 'P' });
  assert.equal(r.usage.status, 'bad ***');
  assert.equal(formatUsageLog(r.usage).includes(TOKEN), false);
});

test('vertex chat: missing token fails without calling fetch or falling back to the key', async (t) => {
  const calls = mockFetch(t, json({}));
  const r = await geminiChat({ key: 'k', vertex: { ...vertex, getToken: async () => null }, model: 'm', prompt: 'P' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /no Vertex AI access token/);
  assert.equal(calls.length, 0);
});

test('vertex chat: missing local attachment returns controlled failure without calling getToken or fetch', async (t) => {
  const root = tempRoot(t, { key: false });
  const calls = mockFetch(t, json({}));
  let tokenCalls = 0;
  const r = await geminiChat({
    vertex: { ...vertex, getToken: async () => { tokenCalls++; return TOKEN; } },
    model: 'gemini-4-neon', prompt: 'P', images: [path.join(root, 'missing.png')],
  });
  assert.equal(r.ok, false);
  assert.match(r.detail, /could not read image attachment/);
  assert.equal(tokenCalls, 0);
  assert.equal(calls.length, 0);
});

test('vertexToken: passes windowsHide, caches per gcloud path, and clears on 401', async (t) => {
  const seen = [];
  let n = 0;
  t.mock.method(childProcess, 'execFile', (bin, args, opts, cb) => {
    seen.push({ bin, args, opts });
    cb(null, `FAKE_VERTEX_TOKEN_${++n}\n`);
  });
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());

  const binA = 'fake-gcloud-a';
  const binB = 'fake-gcloud-b';
  const getA = vertexToken(binA);
  const getB = vertexToken(binB);

  assert.equal(await getA(), 'FAKE_VERTEX_TOKEN_1');
  assert.equal(await getA(), 'FAKE_VERTEX_TOKEN_1');
  assert.equal(await getB(), 'FAKE_VERTEX_TOKEN_2');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].opts.windowsHide, true);
  assert.equal(seen[1].opts.windowsHide, true);

  // 401 on binA invalidates binA's cache entry while leaving binB cached.
  mockFetch(t, json({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }, 401));
  const r = await geminiChat({ vertex: { project: 'proj-1', location: 'global', gcloud: binA, getToken: getA }, model: 'gemini-4-neon', prompt: 'P' });
  assert.equal(r.ok, false);
  assert.equal(await getB(), 'FAKE_VERTEX_TOKEN_2');
  assert.equal(await getA(), 'FAKE_VERTEX_TOKEN_3');
  assert.equal(seen.length, 3);
  // [fork] always the application-default login, never whichever account gcloud has active.
  for (const { args } of seen) assert.deepEqual(args, ['auth', 'application-default', 'print-access-token']);
});
