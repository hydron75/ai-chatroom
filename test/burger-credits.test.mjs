// [fork] lib/burger-credits.mjs: Gemini usage card from AI Burger Clock's credit cache (offline, temp DB).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readVertexTrial, vertexTrialSnapshot, readGoogleCacheValue, CACHE_KEY, STALE_MS } from '../lib/burger-credits.mjs';
import { UsageMonitor } from '../lib/usage.mjs';
import { setLang } from '../lib/i18n.mjs';

const NOW = Date.parse('2026-12-17T23:00:00Z');
const cache = (over = {}) => JSON.stringify({
  version: 1,
  successfulAtUtc: '2026-12-17T22:32:04.609944+00:00',
  reading: {
    provider: 2, currency: 'KRW',
    buckets: [
      { kind: 2, currency: 'KRW', remainingAmount: 336918.38, grantedAmount: 402977, expiresAtUtc: '2027-02-06T15:00:00+00:00', name: 'Welcome credit' },
      { kind: 2, currency: 'KRW', remainingAmount: 13436, grantedAmount: 13436, expiresAtUtc: '2027-12-15T15:00:00+00:00', name: 'Google Developer Program premium benefit - CREDIT_TYPE_MONTHLY' },
    ],
  },
  ...over,
});

function tempDb(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'burger-'));
  const file = path.join(dir, 'burgerclock.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE AppMetadata (Key TEXT PRIMARY KEY, Value TEXT)');
  const ins = db.prepare('INSERT INTO AppMetadata (Key, Value) VALUES (?, ?)');
  for (const [k, v] of rows) ins.run(k, v);
  db.close();
  return { file, dir };
}

test('uses only the Welcome credit bucket and computes used %', () => {
  const s = vertexTrialSnapshot(cache(), NOW);
  assert.equal(s.windows.length, 1);
  assert.equal(s.windows[0].id, 'credit');
  assert.equal(s.windows[0].usedPct, 16.4); // 1 - 336918.38/402977
  assert.equal(s.windows[0].resetsAt, null);
  assert.match(s.plan, /2027/);
});

test('stale cache (older than 3h) is an error, not old numbers shown as fresh', () => {
  const at = new Date(NOW - STALE_MS - 60000).toISOString();
  assert.throws(() => vertexTrialSnapshot(cache({ successfulAtUtc: at }), NOW), /3/);
});

test('missing cache, missing Welcome bucket, zero granted are errors', () => {
  assert.throws(() => vertexTrialSnapshot(null, NOW));
  const noWelcome = JSON.parse(cache());
  noWelcome.reading.buckets = noWelcome.reading.buckets.slice(1);
  assert.throws(() => vertexTrialSnapshot(JSON.stringify(noWelcome), NOW));
  const zero = JSON.parse(cache());
  zero.reading.buckets[0].grantedAmount = 0;
  assert.throws(() => vertexTrialSnapshot(JSON.stringify(zero), NOW));
});

test('reads the DB read-only and leaves it unchanged', async () => {
  const { file, dir } = tempDb([[CACHE_KEY, cache()], ['ApiCreditCache.v1.Claude', '{}']]);
  const before = fs.readFileSync(file);
  const s = await readVertexTrial(file, NOW);
  assert.equal(s.windows[0].usedPct, 16.4);
  assert.deepEqual(fs.readFileSync(file), before);
  // a write through the same read-only path must fail
  const { DatabaseSync: D } = await import('node:sqlite');
  const ro = new D(file, { readOnly: true });
  assert.throws(() => ro.exec("INSERT INTO AppMetadata VALUES ('x','y')"));
  ro.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('missing DB file and missing key', async () => {
  await assert.rejects(readGoogleCacheValue(path.join(os.tmpdir(), 'no-such-burger.db')));
  const { file, dir } = tempDb([]);
  assert.equal(await readGoogleCacheValue(file), null);
  await assert.rejects(readVertexTrial(file, NOW));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('UsageMonitor: skipGemini uses geminiCredits when given, otherwise keeps the old error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  const snap = vertexTrialSnapshot(cache(), NOW);
  const withCredits = new UsageMonitor(root, {}, { skipGemini: true, geminiCredits: async () => snap });
  assert.deepEqual(await withCredits.gemini(), snap);
  const plain = new UsageMonitor(root, {}, { skipGemini: true });
  await assert.rejects(plain.gemini(), /API key mode/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('dates follow the room language, not the process locale', () => {
  setLang('ko');
  const ko = vertexTrialSnapshot(cache(), NOW).plan;
  const fmt = (tag, ms) => [
    new Date(ms).toLocaleDateString(tag, { year: 'numeric', month: 'numeric', day: 'numeric' }),
    new Date(ms).toLocaleTimeString(tag, { hour: 'numeric', minute: '2-digit' }),
  ];
  const expires = Date.parse('2027-02-06T15:00:00Z');
  const checked = Date.parse('2026-12-17T22:32:04Z');
  // Compare with explicitly built formatters: ICU data differs between Node builds.
  const [koDay] = fmt('ko-KR', expires);
  const [, koTime] = fmt('ko-KR', checked);
  assert.ok(ko.includes(koDay), ko);
  assert.ok(ko.includes(koTime), ko);
  assert.match(ko, /2027\. 2\. [67]\./);
  setLang('en');
  const en = vertexTrialSnapshot(cache(), NOW).plan;
  assert.ok(en.includes(fmt('en-US', expires)[0]), en);
  assert.ok(en.includes(fmt('en-US', checked)[1]), en);
  setLang('ko');
});
