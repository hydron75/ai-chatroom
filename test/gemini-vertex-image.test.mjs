// [fork] Offline tests for the Vertex AI image path (geminiImage with vertex). No real network or CLI.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { json, assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { PNG } from '../test-support/gemini-fixtures.mjs'; // [fork] K108: real 2x2 PNG
const { geminiImage, vertexToken, formatUsageLog } = await import('../lib/gemini-api.mjs'); // [fork]
afterEach(assertNoBlockedCalls);

const TOKEN = 'FAKE_VERTEX_TOKEN_FOR_REGRESSION_ONLY';
const vertex = { project: 'proj-1', location: 'global', getToken: async () => TOKEN };
const URL = 'https://aiplatform.googleapis.com/v1/projects/proj-1/locations/global/publishers/google/models/gemini-nano-banana-3:generateContent';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vimg-'));

function mockFetch(t, response) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return response; });
  return calls;
}

test('vertex image: generateContent with bearer token and IMAGE modality, saves the image', async (t) => {
  const calls = mockFetch(t, json({
    candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1120, thoughtsTokenCount: 264, totalTokenCount: 1396 },
  }));
  const outDir = tmp();
  const r = await geminiImage({ key: 'unused', vertex, model: 'gemini-nano-banana-3', prompt: 'an apple', outDir });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.file, path.join(outDir, 'out.png'));
  assert.deepEqual(fs.readFileSync(r.file), PNG);
  assert.deepEqual(r.usage, { input: 12, cached: 0, output: 1120, thoughts: 264, tool: 0, total: 1396, status: 'STOP' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal('x-goog-api-key' in calls[0].init.headers, false);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    contents: [{ role: 'user', parts: [{ text: 'Generate this image:\nan apple' }] }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  });
});

test('vertex image: reference picture goes inline before the text', async (t) => {
  const calls = mockFetch(t, json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }));
  const dir = tmp();
  const ref = path.join(dir, 'ref.png');
  fs.writeFileSync(ref, PNG);
  const r = await geminiImage({ vertex, model: 'gemini-nano-banana-3', prompt: 'P', refImage: ref, refNote: 'N', outDir: dir });
  assert.equal(r.ok, true, r.detail);
  const parts = JSON.parse(calls[0].init.body).contents[0].parts;
  assert.deepEqual(parts, [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }, { text: 'Generate this image:\nP\n\nN' }]);
});

test('vertex image: no image in reply reports text or finishReason, nothing saved', async (t) => {
  mockFetch(t, json({ candidates: [{ content: { parts: [] }, finishReason: 'IMAGE_SAFETY' }] }));
  const outDir = tmp();
  const r = await geminiImage({ vertex, model: 'gemini-nano-banana-3', prompt: 'P', outDir });
  assert.equal(r.ok, false);
  assert.match(r.detail, /no image in reply \(finishReason=IMAGE_SAFETY\)/);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('vertex image: invalid image bytes are rejected', async (t) => {
  mockFetch(t, json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from('not an image at all').toString('base64') } }] } }] }));
  const outDir = tmp();
  const r = await geminiImage({ vertex, model: 'gemini-nano-banana-3', prompt: 'P', outDir });
  assert.equal(r.ok, false);
  assert.match(r.detail, /not a valid png\/jpeg\/webp\/gif/);
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('vertex image: error detail never contains the token', async (t) => {
  mockFetch(t, json({ error: { code: 403, status: 'PERMISSION_DENIED', message: `bad ${TOKEN}` } }, 403));
  const r = await geminiImage({ vertex, model: 'gemini-nano-banana-3', prompt: 'P', outDir: tmp() });
  assert.equal(r.ok, false);
  assert.match(r.detail, /HTTP 403 PERMISSION_DENIED/);
  assert.equal(r.detail.includes(TOKEN), false);
});

// [fork] Failed images still report usage.
test('vertex image: usage and log scrub the token from finishReason', async (t) => {
  mockFetch(t, json({ candidates: [{ finishReason: `bad ${TOKEN}` }] }));
  const r = await geminiImage({ vertex, prompt: 'P' });
  assert.equal(r.usage.status, 'bad ***');
  assert.equal(formatUsageLog(r.usage).includes(TOKEN), false);
});

test('vertex image: missing token fails without calling fetch or falling back to the key', async (t) => {
  const calls = mockFetch(t, json({}));
  const r = await geminiImage({ key: 'k', vertex: { ...vertex, getToken: async () => null }, model: 'm', prompt: 'P', outDir: tmp() });
  assert.equal(r.ok, false);
  assert.match(r.detail, /no Vertex AI access token/);
  assert.equal(calls.length, 0);
});

test('vertex image: 401 clears only that gcloud path\'s cached token, nothing saved', async (t) => {
  let n = 0;
  t.mock.method(childProcess, 'execFile', (bin, args, opts, cb) => cb(null, `FAKE_VERTEX_IMG_TOKEN_${++n}\n`));
  syncBuiltinESMExports();
  t.after(() => syncBuiltinESMExports());

  const getA = vertexToken('fake-gcloud-img-a');
  const getB = vertexToken('fake-gcloud-img-b');
  assert.equal(await getA(), 'FAKE_VERTEX_IMG_TOKEN_1');
  assert.equal(await getB(), 'FAKE_VERTEX_IMG_TOKEN_2');

  mockFetch(t, json({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }, 401));
  const out = tmp();
  const r = await geminiImage({ vertex: { project: 'proj-1', location: 'global', gcloud: 'fake-gcloud-img-a', getToken: getA }, model: 'gemini-nano-banana-3', prompt: 'P', outDir: out });
  assert.equal(r.ok, false);
  assert.match(r.detail, /HTTP 401/);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.equal(await getB(), 'FAKE_VERTEX_IMG_TOKEN_2');
  assert.equal(await getA(), 'FAKE_VERTEX_IMG_TOKEN_3');
});
