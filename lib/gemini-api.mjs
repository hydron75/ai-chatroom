// [fork] Gemini members straight on the Gemini API (Google AI Studio key), no agy in between.
// Used when config agents.gemini.auth = "api". Plain fetch (no packages) against the
// Interactions API (POST /v1beta/interactions), Google's recommended interface; the older
// generateContent still works but is called legacy. Stateless like every other member: the
// room sends the whole brief and turn on each call, so there is nothing to keep between calls.
//
// store: false is NOT optional. By default the Interactions API keeps every request on
// Google's side (55 days on the paid tier), and these requests hold the room's chat and the
// photos the owner posts. With store:false nothing is kept and no interaction id comes back.
//
// The key comes from the caller (.env GEMINI_API_KEY) and only ever travels in the
// x-goog-api-key header. A missing or wrong key just fails; nothing here falls back to agy
// or to a subscription login.
//
// Docs: interactions    https://ai.google.dev/gemini-api/docs/interactions
//       thinking levels https://ai.google.dev/gemini-api/docs/thinking
//       image models    https://ai.google.dev/gemini-api/docs/image-generation
//       prices          https://ai.google.dev/gemini-api/docs/pricing

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const MISSING_KEY = 'GEMINI_API_KEY is missing from .env (auth "api" never falls back to agy or a subscription login)';
// [fork] end_turn: Anthropic's normal stop (lib/provider-api.mjs shares this log format).
const NORMAL_STATUSES = new Set(['completed', 'STOP', 'end_turn']);

export const DEFAULT_IMAGE_MODEL = 'gemini-nano-banana-2.1';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf' };
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

export function scrubSecret(value, secret) {
  const s = String(value ?? '');
  return secret ? s.split(secret).join('***') : s;
}

// Buffer.from(..., 'base64') never fails, so sniff decoded bytes before writing an image file.
function sniffImage(buf) {
  if (buf.length < 12) return null;
  // [fork] K108: follow chunk lengths so signatures and names in the payload cannot pass alone.
  if (buf.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') {
    let data = false;
    for (let i = 8; i + 12 <= buf.length;) {
      const len = buf.readUInt32BE(i);
      const type = buf.toString('latin1', i + 4, i + 8);
      if (i === 8 && (type !== 'IHDR' || len !== 13)) return null;
      if (type === 'IDAT' && len) data = true;
      if (type === 'IEND') return data && !len ? 'image/png' : null;
      i += len + 12;
    }
    return null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const imageInput = (file) => ({
  type: path.extname(file).toLowerCase() === '.pdf' ? 'document' : 'image',
  mime_type: MIME[path.extname(file).toLowerCase()] || 'image/png',
  data: fs.readFileSync(file).toString('base64'),
});

export function readImageInputs(files) {
  try {
    return { ok: true, items: files.map(imageInput) };
  } catch (e) {
    return { ok: false, detail: `could not read image attachment: ${e?.message || e}` };
  }
}

// [fork] In-flight API requests, so stopping the room or removing a member cancels them
// (killAll() only reaches CLI processes). withApiTag(id, fn) labels every request fn makes.
const apiTag = new AsyncLocalStorage();
const inflight = new Set();
const CANCELLED = 'cancelled';
export const withApiTag = (tag, fn) => apiTag.run(tag, fn);
export const currentApiTag = () => apiTag.getStore(); // [fork] CLI children share the member tag
export function abortApi(tag) {
  for (const r of inflight) if (tag === undefined || r.tag === tag) r.ac.abort(CANCELLED);
}

const timeoutDetail = (ms) => `timeout after ${Math.round(ms / 1000)}s`; // [fork]

export async function postJson({ url, headers, body, secret, timeoutMs, onUnauthorized, startedAt }) { // [fork]
  const t0 = startedAt ?? Date.now(); // [fork] count Vertex token time too
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs - (Date.now() - t0)); // [fork]
  const entry = { ac, tag: apiTag.getStore() };
  inflight.add(entry);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    ac.signal.throwIfAborted(); // [fork] ignore late responses, even if the transport resolved
    const raw = await res.text();
    ac.signal.throwIfAborted(); // [fork] do not hand cancelled images to saveImage
    let json = null;
    try { json = JSON.parse(raw); } catch { /* not json */ }
    const ms = Date.now() - t0;
    const e = (Array.isArray(json) ? json[0] : json)?.error; // errors can arrive as [{error: ...}]
    if (!res.ok || !json || e) {
      if (res.status === 401) onUnauthorized?.();
      return { ok: false, ms, detail: scrubSecret(`HTTP ${res.status}${e?.status ? ` ${e.status}` : ''} ${e?.message || scrubSecret(raw, secret).slice(0, 300)}`, secret) }; // [fork] scrub before the cut, or half a key stays
    }
    return { ok: true, json, ms };
  } catch (e) {
    if (ac.signal.reason === CANCELLED) return { ok: false, ms: Date.now() - t0, cancelled: true, detail: 'cancelled' };
    const timedOut = ac.signal.aborted || e?.name === 'AbortError'; // [fork]
    return { ok: false, ms: Date.now() - t0, timedOut, detail: timedOut ? timeoutDetail(timeoutMs) : scrubSecret(`${e?.name}: ${e?.message}`, secret) }; // [fork]
  } finally {
    clearTimeout(timer);
    inflight.delete(entry);
  }
}

async function post({ key, body, timeoutMs }) {
  if (!key) return { ok: false, ms: 0, detail: MISSING_KEY };
  return postJson({
    url: ENDPOINT,
    headers: { 'x-goog-api-key': key },
    body: { ...body, store: false },
    secret: key,
    timeoutMs,
  });
}

// cached: the part of input served from the prompt cache (billed at the cache rate).
// tool: tokens of tool-use prompts (e.g. Google Search grounding).
const usageOf = (json) => {
  const u = json?.usage || {};
  return {
    input: u.total_input_tokens || 0, cached: u.total_cached_tokens || 0, output: u.total_output_tokens || 0,
    thoughts: u.total_thought_tokens || 0, tool: u.total_tool_use_tokens || 0, total: u.total_tokens || 0,
  };
};

// Format usage metadata for data/logs/<id>.log; suppress normal completion statuses (Interactions "completed", Vertex "STOP").
export function formatUsageLog(usage) {
  if (!usage) return '';
  const status = usage.status && !NORMAL_STATUSES.has(usage.status) ? ` status=${usage.status}` : '';
  const cost = Number.isFinite(usage.costUsd) ? ` cost=$${usage.costUsd.toFixed(4)}` : ''; // [fork] xAI reports its own cost
  return ` tokens in=${usage.input} cached=${usage.cached ?? 0} out=${usage.output} think=${usage.thoughts} tool=${usage.tool ?? 0}${cost}${status}`;
}

function interactionErrors(json, secret) {
  if (!Array.isArray(json?.errors)) return '';
  return scrubSecret(json.errors // [fork] before the cut
    .filter((e) => e && typeof e === 'object')
    .map((e) => [e.code, e.message].filter((x) => typeof x === 'string' && x.trim()).join(' '))
    .filter(Boolean)
    .join('; '), secret)
    .slice(0, 300);
}

// Model output blocks only (leaves out thoughts and tool call/result steps); malformed replies yield [].
const outputBlocks = (json) => (Array.isArray(json?.steps) ? json.steps : [])
  .filter((s) => s && typeof s === 'object' && s.type === 'model_output')
  .flatMap((s) => (Array.isArray(s.content) ? s.content : []))
  .filter((c) => c && typeof c === 'object');

// [fork] Vertex AI path for chat turns when agents.gemini.vertex is set.
// Uses generateContent (Vertex Interactions is experimental with partial model coverage;
// generateContent does not store requests). Image generation uses it too (vertexImage).
// Docs: https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/inference
const tokenCache = new Map();
export function vertexToken(gcloud = 'gcloud') {
  return async () => {
    const cached = tokenCache.get(gcloud);
    if (cached && cached.until > Date.now()) return cached.token;
    const token = await new Promise((resolve) => {
      execFile(gcloud, ['auth', 'application-default', 'print-access-token'], { timeout: 20000, windowsHide: true },
        (err, stdout) => resolve(err ? null : String(stdout).trim() || null));
    });
    if (token) tokenCache.set(gcloud, { token, until: Date.now() + 45 * 60 * 1000 });
    return token;
  };
}

function vertexUrl(vertex, model) {
  const location = vertex.location || 'global';
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(vertex.project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

const vertexUsage = (json, status, token) => { // [fork]
  const u = json?.usageMetadata || {};
  return {
    input: u.promptTokenCount || 0, cached: u.cachedContentTokenCount || 0, output: u.candidatesTokenCount || 0,
    thoughts: u.thoughtsTokenCount || 0, tool: u.toolUsePromptTokenCount || 0, total: u.totalTokenCount || 0,
    status: scrubSecret(status, token), // [fork] also logged for images
  };
};

const NO_VERTEX_TOKEN = 'no Vertex AI access token (run: gcloud auth application-default login)';

// [fork] One Vertex generateContent call shared by chat and image: ADC token, Bearer header,
// token scrubbed from errors, cached token dropped on 401. No token = fail, never the key path.
async function vertexPost({ vertex, model, body, timeoutMs }) {
  const t0 = Date.now();
  // [fork] Let abortApi cancel this member before postJson takes over.
  const pending = { ac: new AbortController(), tag: apiTag.getStore() };
  inflight.add(pending);
  // [fork] Stop waiting immediately, but let ADC finish and populate its cache.
  const { signal } = pending.ac;
  const timer = setTimeout(() => pending.ac.abort(), timeoutMs);
  const stopped = Promise.withResolvers();
  signal.addEventListener('abort', stopped.resolve);
  let token;
  try {
    token = await Promise.race([vertex.getToken(), stopped.promise]); // [fork]
  } catch {
    token = null; // [fork] failed ADC lookup
  } finally {
    signal.removeEventListener('abort', stopped.resolve);
    clearTimeout(timer);
    inflight.delete(pending);
  }
  const ms = Date.now() - t0; // [fork] also check the deadline if the timer hasn't run yet
  if (signal.reason === CANCELLED) return { r: { ok: false, ms, cancelled: true, detail: CANCELLED }, token: '' };
  if (signal.aborted || ms >= timeoutMs) return { r: { ok: false, ms, timedOut: true, detail: timeoutDetail(timeoutMs) }, token: '' };
  if (!token) return { r: { ok: false, ms, detail: NO_VERTEX_TOKEN }, token: '' };
  const cacheKey = vertex.gcloud || 'gcloud';
  const r = await postJson({
    url: vertexUrl(vertex, model),
    headers: { authorization: `Bearer ${token}` },
    body,
    secret: token,
    startedAt: t0, // [fork]
    timeoutMs,
    onUnauthorized: () => tokenCache.delete(cacheKey),
  });
  return { r, token };
}

// [fork] Gemini Helium reads only page images of a PDF by default and misreads small print;
// asking for the native text layer too keeps small codes and numbers exact (2026-12-19 test).
function vertexPart(i) {
  const part = { inlineData: { mimeType: i.mime_type, data: i.data } };
  if (i.mime_type === 'application/pdf') part.documentMetadata = { contentLayers: ['PAGE_IMAGE', 'PAGE_TEXT'] };
  return part;
}

async function vertexChat({ vertex, model, effort, system, prompt, images, search, timeoutMs }) {
  const loaded = readImageInputs(images);
  if (!loaded.ok) return { ok: false, text: '', ms: 0, detail: loaded.detail };
  const parts = [...loaded.items.map(vertexPart), { text: prompt }];
  const body = { contents: [{ role: 'user', parts }] };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (effort) body.generationConfig = { thinkingConfig: { thinkingLevel: String(effort).toUpperCase() } };
  if (search) body.tools = [{ googleSearch: {} }];
  const { r, token } = await vertexPost({ vertex, model, body, timeoutMs });
  if (r.cancelled) return { ...r, text: '' }; // [fork] preserve cancellation
  if (!r.ok) return { ok: false, text: '', ms: r.ms, timedOut: r.timedOut, detail: r.detail };
  const cand = r.json.candidates?.[0];
  const text = (Array.isArray(cand?.content?.parts) ? cand.content.parts : [])
    .filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  const status = cand?.finishReason || '';
  const usage = vertexUsage(r.json, status, token); // [fork]
  let detail = '';
  if (!text.trim()) detail = scrubSecret(`empty reply (finishReason=${status || 'none'}${r.json.promptFeedback?.blockReason ? `, blocked=${r.json.promptFeedback.blockReason}` : ''})`, token);
  else if (status && status !== 'STOP') detail = scrubSecret(`finishReason=${status}`, token);
  return { ok: !!text.trim(), text, ms: r.ms, usage, detail };
}

export async function geminiChat({ key, vertex, model, effort, system, prompt, images = [], search = false, timeoutMs = 150000 }) {
  if (vertex?.project) return vertexChat({ vertex, model, effort, system, prompt, images, search, timeoutMs }); // [fork]
  if (!key) return { ok: false, text: '', ms: 0, detail: MISSING_KEY };
  const loaded = readImageInputs(images);
  if (!loaded.ok) return { ok: false, text: '', ms: 0, detail: scrubSecret(loaded.detail, key) };
  const body = { model, input: [...loaded.items, { type: 'text', text: prompt }] };
  if (system) body.system_instruction = system;
  if (effort) body.generation_config = { thinking_level: String(effort).toLowerCase() };
  if (search) body.tools = [{ type: 'google_search' }];

  const r = await post({ key, body, timeoutMs });
  if (!r.ok) return { ok: false, text: '', ms: r.ms, timedOut: r.timedOut, detail: r.detail };
  const text = outputBlocks(r.json).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
  const usage = { ...usageOf(r.json), status: scrubSecret(r.json.status || '', key) }; // [fork]
  let detail = '';
  if (!text.trim()) {
    const errNote = interactionErrors(r.json, key);
    detail = scrubSecret(`empty reply (status=${r.json.status || 'none'}${errNote ? `: ${errNote}` : ''})`, key);
  } else if (r.json.status && r.json.status !== 'completed') {
    detail = scrubSecret(`status=${r.json.status}`, key);
  }
  return { ok: !!text.trim(), text, ms: r.ms, usage, detail };
}

// Decode, check and save one returned image; shared by the key and Vertex paths (and lib/provider-api.mjs).
export function saveImage({ data, declared, outDir, ms, usage, secret }) {
  const buf = Buffer.from(String(data), 'base64');
  const kind = sniffImage(buf);
  if (!kind) return { ok: false, ms, usage, detail: scrubSecret(`image data is not a valid png/jpeg/webp/gif (${buf.length} bytes, declared ${declared || 'none'})`, secret) };
  const file = path.join(outDir, `out${EXT[kind]}`);
  try {
    fs.writeFileSync(file, buf);
  } catch (e) {
    return { ok: false, ms, usage, detail: scrubSecret(`could not save image: ${e?.message || e}`, secret) };
  }
  return { ok: true, file, ms, usage, detail: '' };
}

// [fork] Image on Vertex AI generateContent (same ADC token as chat) when agents.gemini.vertex is set.
// Never falls back to the AI Studio key.
async function vertexImage({ vertex, model, ask, refImage, outDir, timeoutMs }) {
  const loaded = refImage ? readImageInputs([refImage]) : { ok: true, items: [] };
  if (!loaded.ok) return { ok: false, ms: 0, detail: loaded.detail };
  const parts = [...loaded.items.map((i) => ({ inlineData: { mimeType: i.mime_type, data: i.data } })), { text: ask }];
  const body = { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } };
  const { r, token } = await vertexPost({ vertex, model, body, timeoutMs });
  if (r.cancelled) return r; // [fork] preserve cancellation
  if (!r.ok) return { ok: false, ms: r.ms, timedOut: r.timedOut, detail: r.detail };
  const cand = r.json.candidates?.[0];
  const status = cand?.finishReason || '';
  const usage = vertexUsage(r.json, status, token); // [fork]
  const out = (Array.isArray(cand?.content?.parts) ? cand.content.parts : []).filter((p) => p && !p.thought);
  const img = out.find((p) => p.inlineData?.data);
  if (!img) {
    const note = scrubSecret(out.filter((p) => typeof p.text === 'string').map((p) => p.text).join(' '), token).slice(0, 300); // [fork]
    const blocked = r.json.promptFeedback?.blockReason;
    return { ok: false, ms: r.ms, usage, detail: scrubSecret(`no image in reply${note ? `: ${note}` : ` (finishReason=${status || 'none'}${blocked ? `, blocked=${blocked}` : ''})`}`, token) };
  }
  return saveImage({ data: img.inlineData.data, declared: img.inlineData.mimeType, outDir, ms: r.ms, usage, secret: token });
}

export async function geminiImage({ key, vertex, model = DEFAULT_IMAGE_MODEL, prompt, refImage, refNote, outDir, timeoutMs = 240000 }) {
  const ask = `Generate this image:\n${prompt}${refImage && refNote ? `\n\n${refNote}` : ''}`;
  if (vertex?.project) return vertexImage({ vertex, model, ask, refImage, outDir, timeoutMs }); // [fork]
  if (!key) return { ok: false, ms: 0, detail: MISSING_KEY };
  const loaded = refImage ? readImageInputs([refImage]) : { ok: true, items: [] };
  if (!loaded.ok) return { ok: false, ms: 0, detail: scrubSecret(loaded.detail, key) };
  const body = { model, input: [...loaded.items, { type: 'text', text: ask }] };
  const r = await post({ key, body, timeoutMs });
  if (!r.ok) return { ok: false, ms: r.ms, detail: r.detail };
  const blocks = outputBlocks(r.json);
  const img = blocks.find((c) => c.type === 'image' && c.data);
  if (!img) {
    const note = scrubSecret(blocks.filter((c) => typeof c.text === 'string').map((c) => c.text).join(' '), key).slice(0, 300); // [fork]
    const errNote = interactionErrors(r.json, key);
    const why = note || errNote;
    return { ok: false, ms: r.ms, usage: usageOf(r.json), detail: scrubSecret(`no image in reply${why ? `: ${why}` : ` (status=${r.json.status || 'none'})`}`, key) };
  }
  return saveImage({ data: img.data, declared: img.mime_type, outDir, ms: r.ms, usage: usageOf(r.json), secret: key });
}
