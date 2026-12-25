// [fork] Claude, ChatGPT and Grok straight on their APIs, no CLI in between. Used when
// config agents.<id>.auth = "api" (claude, gpt, grok). Plain fetch, no packages, stateless:
// the room sends the whole brief and turn on each call, like lib/gemini-api.mjs.
//
// Keys come from .env (ANTHROPIC_API_KEY, OPENAI_API_KEY, XAI_API_KEY), travel only in a
// request header and are scrubbed from every error text. A missing or wrong key just fails;
// nothing here falls back to a CLI or a subscription login.
//
// store: false is NOT optional for OpenAI and xAI. Both Responses APIs keep requests on their
// side by default (xAI: 30 days), and these requests hold the room's chat and the owner's
// photos. The Anthropic Messages API keeps no conversation state.
//
// Docs: Anthropic messages https://platform.claude.com/docs/en/api/messages
//       OpenAI responses   https://developers.openai.com/api/reference/resources/responses
//       OpenAI images      https://developers.openai.com/api/reference/resources/images
//       xAI responses      https://docs.grok.com/developers/rest-api-reference/inference/responses
//       xAI images         https://docs.grok.com/developers/rest-api-reference/inference/images

import { postJson, scrubSecret, readImageInputs, saveImage } from './gemini-api.mjs';

export const ENDPOINTS = {
  anthropic: 'https://api.anthropic.com/v1/messages',
  openai: 'https://api.openai.com/v1',
  xai: 'https://api.grok.com/v1',
};
export const KEY_NAMES = { claude: 'ANTHROPIC_API_KEY', gpt: 'OPENAI_API_KEY', grok: 'XAI_API_KEY' };
export const DEFAULT_IMAGE_MODELS = { gpt: 'gpt-image-2.6-flare', grok: 'grok-imagine-image-2.0' };

const ANTHROPIC_VERSION = '2026-10-21';
// Server-side refusal fallback: on a safety decline the API re-runs the request on a model
// it picks by refusal category, inside the same call. Only these models accept it.
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-6', 'claude-sonnet-5-5']);
// The CLI's short model names, so an old config.json keeps working after "auth": "api".
const CLAUDE_ALIASES = { sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
export const claudeModel = (m) => CLAUDE_ALIASES[m] || m;

const missingKey = (name) => `${name} is missing from .env (auth "api" never falls back to a CLI or a subscription login)`;
const dataUrl = (i) => `data:${i.mime_type};base64,${i.data}`;
const fail = (detail, ms = 0, extra = {}) => ({ ok: false, text: '', ms, detail, ...extra });

// ---------------------------------------------------------------------------
// Anthropic Messages API

const claudeUsage = (json) => {
  const u = json?.usage || {};
  const cached = u.cache_read_input_tokens || 0;
  const input = (u.input_tokens || 0) + cached + (u.cache_creation_input_tokens || 0);
  return {
    input, cached, output: u.output_tokens || 0, thoughts: 0, // thinking is billed inside output_tokens
    tool: u.server_tool_use?.web_search_requests || 0, total: input + (u.output_tokens || 0), status: json?.stop_reason || '',
  };
};

export async function claudeChat({ key, model, effort, system, prompt, images = [], search = false, cache = true, timeoutMs = 150000, maxTokens = 16000 }) {
  if (!key) return fail(missingKey(KEY_NAMES.claude));
  const loaded = readImageInputs(images);
  if (!loaded.ok) return fail(scrubSecret(loaded.detail, key));
  const id = claudeModel(model);
  const content = [
    ...loaded.items.map((i) => ({ type: i.type, source: { type: 'base64', media_type: i.mime_type, data: i.data } })),
    { type: 'text', text: prompt },
  ];
  // max_tokens 16000: the non-streaming ceiling that keeps a reply inside one HTTP request.
  const body = { model: id, max_tokens: maxTokens, messages: [{ role: 'user', content }] };
  // Cache the brief (5 minutes; tools come before it, so they are covered too).
  if (system) body.system = [{ type: 'text', text: system, ...(cache && { cache_control: { type: 'ephemeral' } }) }];
  if (effort) body.output_config = { effort: String(effort).toLowerCase() };
  if (search) body.tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3 }];
  const headers = { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION };
  if (FALLBACK_MODELS.has(id)) { body.fallbacks = 'default'; headers['anthropic-beta'] = FALLBACK_BETA; }
  const r = await postJson({ url: ENDPOINTS.anthropic, headers, body, secret: key, timeoutMs });
  if (r.cancelled) return fail(r.detail, r.ms, { cancelled: true }); // [fork] Stop photo fallback.
  if (!r.ok) return fail(r.detail, r.ms, { timedOut: r.timedOut });
  const blocks = Array.isArray(r.json.content) ? r.json.content : [];
  const text = blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  const stop = r.json.stop_reason || '';
  const usage = { ...claudeUsage(r.json), status: scrubSecret(stop, key) }; // [fork] logged
  let detail = '';
  if (!text.trim()) detail = scrubSecret(`empty reply (stop_reason=${stop || 'none'}${r.json.stop_details?.category ? `, category=${r.json.stop_details.category}` : ''})`, key);
  else if (stop && stop !== 'end_turn') detail = scrubSecret(`stop_reason=${stop}`, key);
  return { ok: !!text.trim(), text, ms: r.ms, usage, detail };
}

// ---------------------------------------------------------------------------
// OpenAI and xAI Responses API (same request shape; xAI is OpenAI-compatible)

const responsesUsage = (json) => {
  const u = json?.usage || {};
  const usage = {
    input: u.input_tokens || 0, cached: u.input_tokens_details?.cached_tokens || 0, output: u.output_tokens || 0,
    thoughts: u.output_tokens_details?.reasoning_tokens || 0, tool: 0, total: u.total_tokens || 0, status: json?.status || '',
  };
  // xAI reports what the call cost: 1 USD = 10,000,000,000 ticks.
  const ticks = Number(u.cost_in_usd_ticks);
  if (Number.isFinite(ticks)) usage.costUsd = ticks / 1e10;
  return usage;
};

async function responsesChat({ base, keyName, cacheKey, key, model, effort, system, prompt, images, search, cache = true, timeoutMs }) {
  if (!key) return fail(missingKey(keyName));
  const loaded = readImageInputs(images);
  if (!loaded.ok) return fail(scrubSecret(loaded.detail, key));
  const content = [...loaded.items.map((i) => (i.type === 'document' ? { type: 'input_file', filename: 'file.pdf', file_data: dataUrl(i) } : { type: 'input_image', image_url: dataUrl(i) })), { type: 'input_text', text: prompt }];
  const body = { model, input: [{ role: 'user', content }] };
  // Only the brief repeats from turn to turn, so only the brief is cached.
  if (system && cacheKey) { // xAI: automatic prefix cache; the key keeps the room on one cache server
    body.instructions = system;
    body.prompt_cache_key = cacheKey;
  } else if (system) { // OpenAI: instructions are not cacheable from GPT-6.2 on, and the default also bills a cache write for the turn
    body.prompt_cache_options = { mode: 'explicit' };
    body.input.unshift({ role: 'developer', content: [{ type: 'input_text', text: system, ...(cache && { prompt_cache_breakpoint: { mode: 'explicit' } }) }] });
  }
  if (effort) body.reasoning = { effort: String(effort).toLowerCase() };
  if (search) body.tools = [{ type: 'web_search' }];
  body.store = false; // last, so nothing above can turn server-side storage back on
  const r = await postJson({ url: `${base}/responses`, headers: { authorization: `Bearer ${key}` }, body, secret: key, timeoutMs });
  if (r.cancelled) return fail(r.detail, r.ms, { cancelled: true }); // [fork] Stop photo backfill.
  if (!r.ok) return fail(r.detail, r.ms, { timedOut: r.timedOut });
  const out = Array.isArray(r.json.output) ? r.json.output : [];
  const text = out.filter((o) => o?.type === 'message' && Array.isArray(o.content))
    .flatMap((o) => o.content).filter((c) => c?.type === 'output_text' && typeof c.text === 'string').map((c) => c.text).join('');
  const status = r.json.status || '';
  const usage = { ...responsesUsage(r.json), status: scrubSecret(status, key) }; // [fork] logged
  const why = r.json.incomplete_details?.reason || r.json.error?.message || '';
  let detail = '';
  if (!text.trim()) detail = scrubSecret(`empty reply (status=${status || 'none'}${why ? `: ${why}` : ''})`, key);
  else if (status && status !== 'completed') detail = scrubSecret(`status=${status}${why ? ` ${why}` : ''}`, key);
  return { ok: !!text.trim(), text, ms: r.ms, usage, detail };
}

export const openaiChat = (o) => responsesChat({ ...o, base: ENDPOINTS.openai, keyName: KEY_NAMES.gpt, images: o.images || [], timeoutMs: o.timeoutMs || 150000 });
export const xaiChat = (o) => responsesChat({ ...o, base: ENDPOINTS.xai, keyName: KEY_NAMES.grok, cacheKey: 'room-brief', images: o.images || [], timeoutMs: o.timeoutMs || 150000 });

// ---------------------------------------------------------------------------
// Images. Both return base64 (OpenAI always; xAI with response_format b64_json). A looks
// reference goes to the edits endpoint as a data URL, never as a path on this computer.

async function imageCall({ base, keyName, key, body, ref, xai, outDir, timeoutMs }) {
  if (!key) return { ok: false, ms: 0, detail: missingKey(keyName) };
  const loaded = ref ? readImageInputs([ref]) : { ok: true, items: [] };
  if (!loaded.ok) return { ok: false, ms: 0, detail: scrubSecret(loaded.detail, key) };
  const refItem = loaded.items[0];
  let url = `${base}/images/generations`;
  if (refItem) {
    url = `${base}/images/edits`;
    if (xai) body.image = { url: dataUrl(refItem), type: 'image_url' };
    else body.images = [{ image_url: dataUrl(refItem) }];
  }
  const r = await postJson({ url, headers: { authorization: `Bearer ${key}` }, body, secret: key, timeoutMs });
  if (!r.ok) return { ok: false, ms: r.ms, timedOut: r.timedOut, detail: r.detail };
  const usage = responsesUsage(r.json);
  usage.status = '';
  const img = (Array.isArray(r.json.data) ? r.json.data : []).find((d) => d?.b64_json);
  if (!img) return { ok: false, ms: r.ms, usage, detail: scrubSecret(`no image in reply${r.json.data?.[0]?.url ? ' (got a URL, expected b64_json)' : ''}`, key) };
  return saveImage({ data: img.b64_json, declared: img.mime_type, outDir, ms: r.ms, usage, secret: key });
}

const imageAsk = (prompt, ref, refNote) => `${prompt}${ref && refNote ? `\n\n${refNote}` : ''}`;

export function openaiImage({ key, model = DEFAULT_IMAGE_MODELS.gpt, prompt, refImage, refNote, outDir, timeoutMs = 240000 }) {
  return imageCall({ base: ENDPOINTS.openai, keyName: KEY_NAMES.gpt, key, ref: refImage, outDir, timeoutMs,
    body: { model, prompt: imageAsk(prompt, refImage, refNote), n: 1 } });
}

export function xaiImage({ key, model = DEFAULT_IMAGE_MODELS.grok, prompt, refImage, refNote, outDir, timeoutMs = 240000 }) {
  return imageCall({ base: ENDPOINTS.xai, keyName: KEY_NAMES.grok, key, ref: refImage, xai: true, outDir, timeoutMs,
    body: { model, prompt: imageAsk(prompt, refImage, refNote), n: 1, response_format: 'b64_json' } });
}
