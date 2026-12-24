// [fork] Offline tests for history_search (lib/history-search.mjs) and PDFs through "open".
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { json, assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
const { searchHistory } = await import('../lib/history-search.mjs');
const { pdfPages, openPdf } = await import('../lib/pdf.mjs');
const { Store } = await import('../lib/store.mjs');
const { claudeChat, openaiChat, xaiChat } = await import('../lib/provider-api.mjs');
const { geminiChat } = await import('../lib/gemini-api.mjs');
const { buildTurn, buildBrief, parseAction } = await import('../lib/prompt.mjs');
const { Adapters } = await import('../lib/agents.mjs');
afterEach(assertNoBlockedCalls);

const tempDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'history-pdf-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const msg = (id, text, extra = {}) => ({ id, ts: Date.UTC(2026, 11, 1) + id * 60000, from: 'gpt', text, ...extra });

test('history_search: all words must match, neighbours included, gaps marked, recent and system left out', () => {
  const list = [
    msg(1, '떡볶이 얘기'), msg(2, '가게 이름은 한잔마을 떡볶이'), msg(3, '좋네'), msg(4, '딴 얘기'), msg(5, '또 딴 얘기'),
    msg(6, 'Han 떡볶이 한잔마을'), msg(7, '떡볶이 한잔마을 공지', { from: 'system' }), msg(8, '끝'), msg(9, '한잔마을 떡볶이 최근'),
  ];
  const r = searchHistory(list, '  떡볶이 한잔마을 ', { skipLast: 1, nameOf: (x) => x.toUpperCase() });
  assert.equal(r.total, 2);
  assert.deepEqual(r.text.split('\n').map((l) => l.match(/#(\d+)/)?.[1] || l), ['1', '2', '3', '…', '5', '6', '8']);
  assert.match(r.text, /▶ #2 2026-12-\d\d \d\d:\d\d GPT: 가게 이름은/);
  assert.equal(searchHistory(list, 'han', {}).total, 1, 'case-insensitive');
  assert.equal(searchHistory(list, '없는말').total, 0);
  assert.equal(searchHistory(list, '   ').total, 0);
});

test('history_search: newest 8 hits only, long text cut, decomposed Hangul and photo descriptions match', () => {
  const list = Array.from({ length: 30 }, (_, i) => msg(i + 1, `별 ${'가'.repeat(400)}`));
  const r = searchHistory(list, '별');
  assert.deepEqual([r.total, r.shown], [30, 8]);
  assert.ok(r.text.split('\n').every((l) => l.length < 360));
  assert.equal(searchHistory([msg(1, '한잔'.normalize('NFD'))], '한잔').total, 1);
  assert.match(searchHistory([msg(1, '', { attach: { path: 'images/a.png', desc: '크리스마스 트리' } })], '트리').text, /a\.png: 크리스마스 트리/);
  assert.match(searchHistory([msg(1, `${'가'.repeat(900)} 한잔마을 ${'나'.repeat(900)}`)], '한잔마을').text, /: ….*한잔마을.*…$/);
});

// [fork] K048: numbered pages and a real object stream index.
const page = '<< /Type /Page /Parent 1 0 R >>\n';
const pages = (n) => Array.from({ length: n }, (_, i) => `${i + 2} 0 obj\n${page}endobj`).join('\n');
function objectStream(index, body, n) {
  const z = zlib.deflateSync(index + body);
  return Buffer.concat([Buffer.from(`9 0 obj\n<< /Type /ObjStm /N ${n} /First ${index.length} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
    z, Buffer.from('\nendstream\nendobj\n')]);
}

test('pdfPages: plain and compressed page objects counted; locked, broken and non-PDF files give 0', () => {
  assert.equal(pdfPages(Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Pages /Count 3 >> endobj\n${pages(3)}`)), 3);
  const index = Array.from({ length: 4 }, (_, i) => `${i + 2} ${i * page.length} `).join('');
  const packed = Buffer.concat([Buffer.from('%PDF-1.5\n'), objectStream(index, page.repeat(4), 4)]);
  assert.equal(pdfPages(packed), 4);
  assert.equal(pdfPages(Buffer.from(`%PDF-1.4\n${pages(2)}\ntrailer << /Encrypt 9 0 R >>`)), 0);
  assert.equal(pdfPages(Buffer.from(pages(2))), 0);
  assert.equal(pdfPages(Buffer.from('%PDF-1.4 nothing here')), 0);
  const obj = objectStream('6 0 ', '<<>>' + ' '.repeat(19 * 1024 * 1024), 1);
  assert.equal(pdfPages(Buffer.concat([Buffer.from(`%PDF-1.5\n${pages(2)}\n`), ...Array(50).fill(obj)])), 0, 'stops unpacking');
});

test('store: a PDF can be opened but members cannot write, edit or delete it', (t) => {
  const store = new Store(tempDir(t));
  fs.writeFileSync(store.abs('a.pdf'), '%PDF-1.4');
  assert.deepEqual(store.readFile('a.pdf'), { rel: 'a.pdf', pdf: true, size: 8 });
  for (const op of ['write', 'append', 'edit', 'delete']) assert.throws(() => store.applyFileOp({ op, path: 'a.PDF', content: 'x' }, 'gpt'));
  for (const op of ['write', 'append', 'edit', 'delete']) assert.throws(() => store.applyFileOp({ op, path: 'a.pdf', content: 'x', find: '%' }, 'gpt'));
  assert.equal(fs.readFileSync(store.abs('a.pdf'), 'utf8'), '%PDF-1.4');
  const turn = buildTurn('gpt', { store, cfg: { historyForPrompt: 5 }, agent: { seen: 0 }, reason: 'open', openFile: { rel: 'a.pdf', pdf: store.abs('a.pdf') } });
  assert.match(turn, /a\.pdf\]/);
  assert.equal(turn.includes('undefined'), false);
});

test('PDF goes inline in each API request in its own shape, store stays false', async (t) => {
  const file = path.join(tempDir(t), 'a.pdf');
  fs.writeFileSync(file, '%PDF-1.4');
  const data = fs.readFileSync(file).toString('base64');
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { bodies.push(JSON.parse(init.body)); return json({}); });
  const o = { key: 'FAKE_KEY_FOR_TESTS_ONLY', model: 'm', prompt: 'TURN', images: [file] };
  await claudeChat(o); await openaiChat(o); await xaiChat(o); await geminiChat(o);
  await geminiChat({ ...o, vertex: { project: 'p', getToken: async () => 'FAKE_TOKEN' } });
  assert.deepEqual(bodies[0].messages[0].content[0], { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
  for (const b of bodies.slice(1, 3)) {
    assert.deepEqual(b.input[0].content[0], { type: 'input_file', filename: 'file.pdf', file_data: `data:application/pdf;base64,${data}` });
    assert.equal(b.store, false);
  }
  assert.deepEqual(bodies[3].input[0], { type: 'document', mime_type: 'application/pdf', data });
  assert.equal(bodies[3].store, false);
  assert.deepEqual(bodies[4].contents[0].parts[0], { inlineData: { mimeType: 'application/pdf', data }, documentMetadata: { contentLayers: ['PAGE_IMAGE', 'PAGE_TEXT'] } });
});

test('only members on an API can read PDFs', (t) => {
  const a = new Adapters(tempDir(t), { agents: { claude: { auth: 'api' }, gpt: {}, grok: { auth: 'api' }, gemini: { auth: 'api' } }, bins: { claude: 'x', codex: 'x', grok: 'x', agy: 'x' } });
  assert.deepEqual(['claude', 'gpt', 'grok', 'gemini'].map((id) => a.canReadPdf(id)), [true, false, true, true]);
});

test('a reply with only history_search or open is still an action', () => {
  assert.deepEqual(parseAction('{"history_search":"떡볶이"}'), { history_search: '떡볶이' });
  assert.deepEqual(parseAction('{"open":"a.pdf"}'), { open: 'a.pdf' });
});

test('openPdf: file handed over, or the reason it is refused; the brief offers PDFs only to members that can read them', (t) => {
  const abs = path.join(tempDir(t), 'a.pdf');
  const texts = { pdfCli: 'CLI', pdfBad: 'BAD', pdfTooBig: (mb, max) => `BIG ${mb}/${max}`, pdfTooLong: (n, max) => `LONG ${n}/${max}` };
  const open = (n, o = {}) => { fs.writeFileSync(abs, `%PDF-1.4\n${pages(n)}`); return openPdf({ rel: 'a.pdf', size: o.size ?? 10 }, abs, o.can ?? true, texts); };
  assert.deepEqual(open(50), { rel: 'a.pdf', pdf: abs });
  assert.deepEqual(open(51), { rel: 'a.pdf', text: 'LONG 51/50' });
  assert.deepEqual(open(0), { rel: 'a.pdf', text: 'BAD' });
  assert.deepEqual(open(1, { can: false }), { rel: 'a.pdf', text: 'CLI' });
  assert.deepEqual(open(1, { size: 11 * 1024 * 1024 }), { rel: 'a.pdf', text: 'BIG 11.0/10' });
  assert.equal(buildBrief('gpt', {}, { canReadPdf: true }).includes('.pdf'), true);
  assert.equal(buildBrief('gpt', {}).includes('.pdf'), false);
});

test('boost turns put no cache marker on the brief', async (t) => {
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { bodies.push(init.body); return json({}); });
  const o = { key: 'FAKE_KEY_FOR_TESTS_ONLY', model: 'm', system: 'BRIEF', prompt: 'TURN', cache: false };
  await claudeChat(o); await openaiChat(o);
  assert.equal(bodies.every((b) => b.includes('BRIEF') && !/cache_control|prompt_cache_breakpoint/.test(b)), true);
  assert.match(bodies[1], /"prompt_cache_options":\{"mode":"explicit"\}/);
});
