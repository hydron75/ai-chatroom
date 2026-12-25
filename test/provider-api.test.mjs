// [fork] Offline tests for lib/provider-api.mjs (Claude, ChatGPT, Grok on their APIs) and
// lib/api-usage.mjs (their usage cards). Fake keys, mocked fetch, no network, no CLI.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { json, assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
import { PNG } from '../test-support/gemini-fixtures.mjs';
// Dynamic imports ensure the deny-by-default guard runs before app modules are loaded.
const { claudeChat, openaiChat, xaiChat, openaiImage, xaiImage, ENDPOINTS } = await import('../lib/provider-api.mjs');
const { apiCreditSnapshot, spendSnapshot, recordSpend, grokApiUsage } = await import('../lib/api-usage.mjs');
const { Adapters } = await import('../lib/agents.mjs');
const { UsageMonitor } = await import('../lib/usage.mjs');
const { setLang } = await import('../lib/i18n.mjs');
afterEach(assertNoBlockedCalls);
setLang('en');

const AKEY = 'FAKE_ANTHROPIC_KEY_FOR_TESTS_ONLY_1';
const OKEY = 'FAKE_OPENAI_KEY_FOR_TESTS_ONLY_2';
const XKEY = 'FAKE_XAI_KEY_FOR_TESTS_ONLY_3';

function fetchMock(t, ...responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body), headers: Object.fromEntries(new Headers(init.headers)) });
    const next = responses[calls.length - 1];
    if (!next) throw new Error('Unexpected additional fetch');
    return typeof next === 'function' ? next(url, init) : next;
  });
  t.after(() => {
    assert.equal(calls.length, responses.length, 'unexpected request count / retry / fallback');
    for (const c of calls) {
      assert.equal(c.init.method, 'POST');
      for (const k of [AKEY, OKEY, XKEY]) assert.equal(c.init.body.includes(k), false, 'key leaked into request body');
    }
  });
  return calls;
}

const claudeReply = (extra = {}) => json({
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"action":' }, { type: 'text', text: '"pass"}' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 7, server_tool_use: { web_search_requests: 1 } },
  ...extra,
});
const respReply = (extra = {}) => json({
  status: 'completed',
  output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text: '{"action":"pass"}' }] }],
  usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 4 }, output_tokens: 9, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 29 },
  ...extra,
});

function tempDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-api-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// ---- Anthropic ----

test('claude: messages request shape, alias mapped, fallback on, text joined, usage mapped', async (t) => {
  const calls = fetchMock(t, claudeReply());
  const r = await claudeChat({ key: AKEY, model: 'sonnet', effort: 'High', system: 'BRIEF', prompt: 'TURN', search: true });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.text, '{"action":"pass"}');
  assert.equal(calls[0].url, ENDPOINTS.anthropic);
  assert.deepEqual(calls[0].headers, {
    'content-type': 'application/json', 'x-api-key': AKEY, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01',
  });
  assert.deepEqual(calls[0].body, {
    model: 'claude-sonnet-5-6', max_tokens: 16000, messages: [{ role: 'user', content: [{ type: 'text', text: 'TURN' }] }],
    system: [{ type: 'text', text: 'BRIEF', cache_control: { type: 'ephemeral' } }], output_config: { effort: 'high' }, tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }], fallbacks: 'default',
  });
  assert.deepEqual(r.usage, { input: 15, cached: 5, output: 7, thoughts: 0, tool: 1, total: 22, status: 'end_turn' });
});

test('claude: models without server-side fallback get no fallbacks field or beta header; no effort when unset', async (t) => {
  const calls = fetchMock(t, claudeReply());
  await claudeChat({ key: AKEY, model: 'claude-haiku-5-5', prompt: 'TURN' });
  assert.equal(Object.hasOwn(calls[0].body, 'fallbacks'), false);
  assert.equal(Object.hasOwn(calls[0].body, 'output_config'), false);
  assert.equal(Object.hasOwn(calls[0].body, 'tools'), false);
  assert.equal(calls[0].headers['anthropic-beta'], undefined);
});

test('claude: photos go inline as base64 image blocks before the text', async (t) => {
  const dir = tempDir(t);
  const f = path.join(dir, 'p.png');
  fs.writeFileSync(f, PNG);
  const calls = fetchMock(t, claudeReply());
  await claudeChat({ key: AKEY, model: 'opus', prompt: 'TURN', images: [f] });
  assert.deepEqual(calls[0].body.messages[0].content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
    { type: 'text', text: 'TURN' },
  ]);
});

test('claude: missing key fails without any request', async () => {
  const r = await claudeChat({ key: null, model: 'sonnet', prompt: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /ANTHROPIC_API_KEY is missing/);
});

test('claude: HTTP error is reported with the key scrubbed', async (t) => {
  fetchMock(t, json({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${AKEY}` } }, 401));
  const r = await claudeChat({ key: AKEY, model: 'sonnet', prompt: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /HTTP 401/);
  assert.equal(r.detail.includes(AKEY), false);
});

test('claude: refusal with no text is a failure that names the category', async (t) => {
  fetchMock(t, json({ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, usage: {} }));
  const r = await claudeChat({ key: AKEY, model: 'sonnet', prompt: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /stop_reason=refusal, category=cyber/);
});

// ---- OpenAI / xAI Responses ----

test('gpt: responses request has store:false (even if asked otherwise), cached brief, reasoning, inline photo', async (t) => {
  const dir = tempDir(t);
  const f = path.join(dir, 'p.png');
  fs.writeFileSync(f, PNG);
  const calls = fetchMock(t, respReply());
  const r = await openaiChat({ key: OKEY, model: 'gpt-6-sol', effort: 'low', system: 'BRIEF', prompt: 'TURN', images: [f], search: true, store: true });
  assert.equal(r.ok, true, r.detail);
  assert.equal(r.text, '{"action":"pass"}');
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.deepEqual(calls[0].headers, { 'content-type': 'application/json', authorization: `Bearer ${OKEY}` });
  assert.deepEqual(calls[0].body, {
    model: 'gpt-6-sol',
    input: [{ role: 'developer', content: [{ type: 'input_text', text: 'BRIEF', prompt_cache_breakpoint: { mode: 'explicit' } }] },
      { role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${PNG.toString('base64')}` }, { type: 'input_text', text: 'TURN' }] }],
    prompt_cache_options: { mode: 'explicit' }, reasoning: { effort: 'low' }, tools: [{ type: 'web_search' }], store: false,
  });
  assert.deepEqual(r.usage, { input: 20, cached: 4, output: 9, thoughts: 3, tool: 0, total: 29, status: 'completed' });
});

test('gpt: incomplete reply with no text fails with the reason', async (t) => {
  fetchMock(t, respReply({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }));
  const r = await openaiChat({ key: OKEY, model: 'gpt-6-sol', prompt: 'x' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /status=incomplete: max_output_tokens/);
});

test('grok: xAI endpoint, store:false, Bearer key, cost ticks become costUsd', async (t) => {
  const calls = fetchMock(t, respReply({ usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, cost_in_usd_ticks: 25000000 } }));
  const r = await xaiChat({ key: XKEY, model: 'grok-4.7', effort: 'low', system: 'B', prompt: 'T' });
  assert.equal(calls[0].body.instructions, 'B');
  assert.equal(calls[0].body.prompt_cache_key, 'room-brief');
  assert.equal(r.ok, true, r.detail);
  assert.equal(calls[0].url, 'https://api.grok.com/v1/responses');
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].headers.authorization, `Bearer ${XKEY}`);
  assert.equal(r.usage.costUsd, 0.0025);
});

test('gpt / grok: missing key fails without any request', async () => {
  assert.match((await openaiChat({ key: '', model: 'm', prompt: 'x' })).detail, /OPENAI_API_KEY is missing/);
  assert.match((await xaiChat({ key: '', model: 'm', prompt: 'x' })).detail, /XAI_API_KEY is missing/);
});

// ---- Images ----

test('gpt image: generations without a reference, edits with it as a data URL; file saved', async (t) => {
  const dir = tempDir(t);
  const ref = path.join(dir, 'ref.png');
  fs.writeFileSync(ref, PNG);
  const calls = fetchMock(t, json({ data: [{ b64_json: PNG.toString('base64') }] }), json({ data: [{ b64_json: PNG.toString('base64') }] }));
  const a = await openaiImage({ key: OKEY, prompt: 'a cat', outDir: dir });
  assert.equal(a.ok, true, a.detail);
  assert.deepEqual(fs.readFileSync(a.file), PNG);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/generations');
  assert.deepEqual(calls[0].body, { model: 'gpt-image-2.6-flare', prompt: 'a cat', n: 1 });
  await openaiImage({ key: OKEY, prompt: 'a cat', refImage: ref, refNote: 'NOTE', outDir: dir });
  assert.equal(calls[1].url, 'https://api.openai.com/v1/images/edits');
  assert.deepEqual(calls[1].body.images, [{ image_url: `data:image/png;base64,${PNG.toString('base64')}` }]);
  assert.equal(calls[1].body.prompt, 'a cat\n\nNOTE');
});

test('grok image: b64_json requested, reference as image.url data URL, bad bytes rejected', async (t) => {
  const dir = tempDir(t);
  const ref = path.join(dir, 'ref.png');
  fs.writeFileSync(ref, PNG);
  const calls = fetchMock(t, json({ data: [{ b64_json: Buffer.from('not an image at all').toString('base64') }] }));
  const r = await xaiImage({ key: XKEY, prompt: 'a dog', refImage: ref, outDir: dir });
  assert.equal(r.ok, false);
  assert.match(r.detail, /not a valid png/);
  assert.equal(calls[0].url, 'https://api.grok.com/v1/images/edits');
  assert.equal(calls[0].body.response_format, 'b64_json');
  assert.deepEqual(calls[0].body.image, { url: `data:image/png;base64,${PNG.toString('base64')}`, type: 'image_url' });
});

// ---- Adapters wiring ----

function apiRoom(t) {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, '.env'), `ANTHROPIC_API_KEY=${AKEY}\nOPENAI_API_KEY=${OKEY}\nXAI_API_KEY=${XKEY}\n`);
  const cfg = {
    bins: Object.fromEntries(['claude', 'codex', 'grok', 'agy'].map((x) => [x, path.join(root, `never-run-${x}`)])),
    webSearch: false, turnTimeoutSec: 3, boost: { timeoutSec: 9 },
    agents: {
      claude: { auth: 'api', model: 'sonnet', boost: { model: 'opus' } },
      gpt: { auth: 'api', model: 'gpt-6-sol', effort: 'low', imageModel: 'gpt-6-luna' },
      grok: { auth: 'api', model: 'grok-4.7', effort: 'low' },
      gemini: { model: 'x' },
    },
  };
  return { root, adapters: new Adapters(root, cfg) };
}

test('adapters: auth "api" members are available without CLIs, Grok can see photos, CLIs never run', async (t) => {
  const { adapters } = apiRoom(t);
  const av = adapters.available();
  assert.equal(av.claude, true);
  assert.equal(av.gpt, true);
  assert.equal(av.grok, true);
  assert.equal(adapters.canSee('grok'), true);
  const calls = fetchMock(t, claudeReply(), respReply(), respReply({ usage: { cost_in_usd_ticks: 1e8 } }));
  for (const id of ['claude', 'gpt', 'grok']) {
    const r = await adapters.chat(id, 'BRIEF', 'TURN', { boost: id === 'claude' });
    assert.equal(r.ok, true, r.detail);
  }
  assert.equal(calls[0].body.model, 'claude-opus-5-6'); // boost model, alias mapped
  assert.equal(calls[0].headers['x-api-key'], AKEY);
  assert.equal(calls[1].headers.authorization, `Bearer ${OKEY}`);
  assert.equal(calls[2].headers.authorization, `Bearer ${XKEY}`);
});

test('adapters: grok spend is tallied from xAI cost; gpt image swaps a chat imageModel for the image default', async (t) => {
  const { root, adapters } = apiRoom(t);
  const calls = fetchMock(t, respReply({ usage: { cost_in_usd_ticks: 2e9 } }), json({ data: [{ b64_json: PNG.toString('base64') }] }));
  await adapters.chat('grok', 'B', 'T');
  assert.match(spendSnapshot(root, 'grok').plan, /today \$0\.20/);
  const img = await adapters.image('gpt', 'a cat');
  assert.equal(img.ok, true, img.detail);
  assert.equal(calls[1].body.model, 'gpt-image-2.6-flare');
});

test('adapters: photo description goes through the Claude API when Claude is on auth "api"', async (t) => {
  const { root, adapters } = apiRoom(t);
  const f = path.join(root, 'p.png');
  fs.writeFileSync(f, PNG);
  const calls = fetchMock(t, json({ content: [{ type: 'text', text: '  A cat\n on a mat. ' }], stop_reason: 'end_turn', usage: {} }));
  const r = await adapters.describeImage(f);
  assert.deepEqual(r, { ok: true, text: 'A cat on a mat.' });
  assert.equal(calls[0].body.output_config.effort, 'low');
});

// ---- Usage cards ----

const NOW = Date.parse('2026-12-18T08:00:00Z');
const cache = (buckets, extra = {}) => JSON.stringify({
  version: 1, successfulAtUtc: '2026-12-18T07:30:00Z',
  reading: { provider: 0, currency: 'USD', totalAvailable: buckets.reduce((s, b) => s + b.remainingAmount, 0), buckets, soonestExpiryUtc: '2026-12-23T00:00:00Z', ...extra },
});

test('usage: API credit with granted amounts gives one bar; synthetic values only', () => {
  const s = apiCreditSnapshot('OpenAI', cache([{ kind: 1, currency: 'USD', remainingAmount: 25, grantedAmount: 100 }]), NOW);
  assert.deepEqual(s.windows, [{ id: 'credit', label: 'API credit', usedPct: 75, resetsAt: null }]);
  assert.match(s.plan, /^\$25\.00 left · first expiry /);
});

test('usage: an empty bucket without a granted amount does not hide the bar', () => {
  const s = apiCreditSnapshot('Claude', cache([{ kind: 0, currency: 'USD', remainingAmount: 0, grantedAmount: null }, { kind: 1, currency: 'USD', remainingAmount: 75, grantedAmount: 100 }]), NOW);
  assert.deepEqual(s.windows, [{ id: 'credit', label: 'API credit', usedPct: 25, resetsAt: null }]);
});

test('usage: purchased credit without a granted amount shows the balance line and no bar', () => {
  const s = apiCreditSnapshot('Claude', cache([{ kind: 0, currency: 'USD', remainingAmount: 12.5, grantedAmount: null }]), NOW);
  assert.deepEqual(s.windows, []);
  assert.match(s.plan, /^\$12\.50 left/);
});

test('usage: missing, broken or stale cache throws a readable error', () => {
  assert.throws(() => apiCreditSnapshot('Claude', null, NOW), /No Claude API credit record/);
  assert.throws(() => apiCreditSnapshot('Claude', '{', NOW), /Could not read the Claude/);
  assert.throws(() => apiCreditSnapshot('Claude', cache([]), NOW + 4 * 3600000), /3h old|4h old/);
});

test('usage: room spend tally sums today and 30 days per member and drops old lines', (t) => {
  const root = tempDir(t);
  recordSpend(root, 'grok', 0.5, NOW - 40 * 24 * 3600000);
  recordSpend(root, 'grok', 1, NOW - 10 * 24 * 3600000);
  recordSpend(root, 'grok', 0.25, NOW);
  recordSpend(root, 'gpt', 9, NOW);
  recordSpend(root, 'grok', 0, NOW); // zero is not written
  assert.equal(spendSnapshot(root, 'grok', NOW).plan, "This room's xAI API spend: today $0.25 · 30 days $1.25");
  assert.equal(fs.readFileSync(path.join(root, 'data', 'api-spend.jsonl'), 'utf8').trim().split('\n').length, 3);
  assert.equal(spendSnapshot(root, 'claude', NOW).plan, 'No xAI API spend recorded in this room yet');
});

test('usage: grok card shows the weekly pool bar with the room spend, and keeps the spend when the pool query fails', async (t) => {
  const root = tempDir(t);
  recordSpend(root, 'grok', 0.5);
  const windows = [{ id: 'week', label: 'Weekly credits', usedPct: 5, resetsAt: NOW }];
  const ok = await grokApiUsage(root, async () => ({ plan: 'SuperGrok', windows, note: null }));
  assert.deepEqual(ok.windows, windows);
  assert.match(ok.plan, /today \$0\.50 · 30 days \$0\.50$/);
  const bad = await grokApiUsage(root, async () => { throw new Error('not signed in'); });
  assert.deepEqual(bad.windows, []);
  assert.match(bad.plan, /today \$0\.50 .* · weekly limit check failed$/);
});

test('adapters: each drawing goes to its own provider with its own key', async (t) => {
  const { adapters } = apiRoom(t);
  const image = () => json({ data: [{ b64_json: PNG.toString('base64') }] });
  const calls = fetchMock(t, image(), image());
  for (const id of ['grok', 'gpt']) assert.equal((await adapters.image(id, 'draw')).ok, true);
  assert.deepEqual(calls.map((c) => [c.url, c.headers.authorization]), [
    ['https://api.grok.com/v1/images/generations', `Bearer ${XKEY}`], ['https://api.openai.com/v1/images/generations', `Bearer ${OKEY}`]]);
});

test('adapters: gpt and grok send store:false on ordinary and boosted turns', async (t) => {
  const { adapters } = apiRoom(t);
  const calls = fetchMock(t, respReply(), respReply(), respReply(), respReply());
  for (const id of ['gpt', 'grok']) for (const boost of [false, true]) await adapters.chat(id, 'BRIEF', 'TURN', { boost });
  assert.deepEqual(calls.map((c) => c.body.store), [false, false, false, false]);
});

test('gpt / grok: a key echoed in an error is scrubbed', async (t) => {
  const { adapters } = apiRoom(t);
  const echo = (key) => json({ error: { message: `bad ${key} and ${key}` } }, 401);
  fetchMock(t, echo(OKEY), () => { throw new Error(`socket ${OKEY}`); }, echo(XKEY), () => { throw new Error(`socket ${XKEY}`); });
  for (const [id, key] of [['gpt', OKEY], ['grok', XKEY]]) {
    for (const why of [/HTTP 401/, /socket/]) {
      const r = await adapters.chat(id, 'BRIEF', 'TURN');
      assert.equal(r.ok, false);
      assert.match(r.detail, why);
      assert.equal(r.detail.includes(key), false);
    }
  }
});

test('adapters: a missing or refused key fails; the subscription CLI is never tried', async (t) => {
  const { root, adapters } = apiRoom(t);
  const ids = ['claude', 'gpt', 'grok'];
  fetchMock(t, ...ids.map(() => json({ error: { message: 'no' } }, 401)));
  for (const [keys, why] of [[true, /^api HTTP 401/], [false, /^api .*_API_KEY is missing/]]) {
    if (!keys) fs.rmSync(path.join(root, '.env'));
    for (const id of ids) {
      const r = await adapters.chat(id, 'BRIEF', 'TURN');
      assert.equal(r.ok, false);
      assert.match(r.detail, why);
    }
  }
});

test('adapters: photos and PDFs reach each provider', async (t) => {
  const { root, adapters } = apiRoom(t);
  const pdf = Buffer.from('%PDF-1.7 fake');
  const images = [path.join(root, 'p.png'), path.join(root, 'd.pdf')];
  fs.writeFileSync(images[0], PNG);
  fs.writeFileSync(images[1], pdf);
  const calls = fetchMock(t, claudeReply(), respReply(), respReply());
  for (const id of ['claude', 'gpt', 'grok']) assert.equal((await adapters.chat(id, 'BRIEF', 'TURN', { images })).ok, true);
  const parts = [calls[0].body.messages[0].content, ...calls.slice(1).map((c) => c.body.input.at(-1).content)];
  assert.deepEqual(parts.map((list) => list.map((x) => x.type)),
    [['image', 'document', 'text'], ['input_image', 'input_file', 'input_text'], ['input_image', 'input_file', 'input_text']]);
  for (const list of parts) for (const [i, bytes] of [PNG, pdf].entries()) assert.ok(JSON.stringify(list[i]).includes(bytes.toString('base64')));
});

test('usage: a member on auth "api" shows its API credit, not the subscription limits', async (t) => {
  let api = 0, cli = 0;
  const monitor = new UsageMonitor(tempDir(t), {}, { overrides: { gpt: async () => { api++; return { plan: null, windows: [{ id: 'credit', usedPct: 75 }] }; } } });
  monitor.gpt = async () => { cli++; return { plan: null, windows: [] }; };
  await monitor.pollAll(['gpt']);
  assert.deepEqual([api, cli, monitor.latest.gpt.windows[0].usedPct], [1, 0, 75]);
});
