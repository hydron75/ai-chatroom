// [fork] Keep parser regressions offline and isolate slow PDF inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pdfPages } from '../lib/pdf.mjs';
import { readLink } from '../lib/link-reader.mjs';
import { Router } from '../lib/router.mjs';

// [fork] Losing just one page would let an oversized document through.
const obj = (id, body) => `${id} 0 obj\n${body}\nendobj\n`;
const pdf = (...objects) => Buffer.from('%PDF-1.7\n' + objects.join(''), 'latin1');
const pages = Array.from({ length: 50 }, (_, i) => obj(i + 1, '<</Type/Page>>')).join('');
for (const [name, note] of [
  ['nested parentheses followed by a percent sign', '(one (two) 100%)'],
  ['an endobj in a string', '(not endobj yet)'],
  ['an endobj in a comment', '(text) % endobj\r'],
  ['escaped parentheses', '(right \\) endobj and left \\( \\\\)'],
  ['a stream in a string', '(stream\nstill text)'],
  ['a stream in a comment', '(text) % stream\n'],
  ['a name that looks like a marker', '/endobj'],
]) {
  test(`pdfPages counts all 51 pages with ${name}`, () => {
    assert.equal(pdfPages(pdf(pages, obj(51, `<</Note ${note} /Type/Page>>`))), 51);
  });
}

function packed(body) {
  const data = '51 0 ' + body;
  return obj(52, `<</Type/ObjStm /N 1 /First 5 /Length ${data.length}>>\nstream\n${data}\nendstream`);
}

test('pdfPages skips nested strings inside object stream members', () => {
  assert.equal(pdfPages(pdf(pages, packed('<</Note ((inner) %) /Type/Page>>'))), 51);
});

test('pdfPages accepts a stream keyword followed by a space or a bare carriage return', () => {
  for (const end of [' \r\n', '\r', '\n']) {
    assert.equal(pdfPages(pdf(pages, `52 0 obj <</Length 3>>\nstream${end}((%\nendstream\nendobj\n`)), 50);
  }
});

test('pdfPages rejects unterminated strings in plain and packed objects', () => {
  const bad = '<</Note (unclosed /Type/Page>>';
  assert.equal(pdfPages(pdf(pages, obj(51, bad))), 0);
  assert.equal(pdfPages(pdf(pages, packed(bad))), 0);
});

test('pdfPages ignores commented object headers between pages', () => {
  assert.equal(pdfPages(pdf(pages, '% 1 0 obj (\n', obj(51, '<</Type/Page>>'))), 51);
});

test('pdfPages rejects a missing stream boundary even after a complete page tree', () => {
  const file = pdf(obj(1, '<</Type/Catalog /Pages 2 0 R>>'), obj(2, '<</Type/Pages /Kids[3 0 R]>>'),
    obj(3, '<</Type/Page>>'), '4 0 obj <</Length 50>>\nstream\ntruncated');
  assert.equal(pdfPages(file), 0);
});

test('pdfPages finds the trailer root past a quoted dictionary terminator', () => {
  const file = pdf(pages, obj(51, '<</Type/Catalog /Pages 52 0 R>>'), obj(52, '<</Type/Pages /Kids[1 0 R]>>'),
    obj(53, '<</Type/Catalog /Pages 54 0 R>>'), obj(54, '<</Type/Pages /Kids[1 0 R 2 0 R]>>'),
    'trailer <</Note (>>) /Root 51 0 R>>');
  assert.equal(pdfPages(file), 1);
});

test('pdfPages bounds work on deep nesting and repeated unterminated objects', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', String.raw`
    import assert from 'node:assert/strict';
    import { pdfPages } from './lib/pdf.mjs';
    const count = (s) => pdfPages(Buffer.from('%PDF-1.7\n1 0 obj <</Type/Page>> endobj\n' + s));
    for (const n of [512 * 1024, 1024 * 1024]) {
      assert.equal(count('2 0 obj (' + '\\('.repeat(n / 2) + ' endobj'), 0);
      const open = '2 0 obj ' + '('.repeat(n);
      assert.equal(count(open + ' endobj'), 0);
      assert.equal(count(open + ')'.repeat(n) + ' endobj'), 1);
      assert.equal(count('2 0 obj ( endobj\n'.repeat(n / 16)), 0);
    }
  `], { cwd: new URL('../', import.meta.url), env: {}, encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

// [fork] Exercise both forms of a redirect echo without opening a socket.
function redirected(t, location, content, type = 'text/plain') {
  let first = true;
  t.mock.method(https, 'get', (url, opts, respond) => {
    const res = Readable.from([Buffer.from(content)]);
    res.statusCode = first ? 302 : 200;
    res.headers = first ? { location } : { 'content-type': type };
    first = false;
    respond(res);
    return res;
  });
  return readLink('https://example.invalid/');
}

test('short redirects preserve unrelated URLs and the end of a long page', async (t) => {
  const text = 'https://unrelated.invalid/a?v=2 https://unrelated.invalid/?v=2 '.repeat(300) + 'END';
  const page = await redirected(t, '?v=2', text);
  assert.equal(page.cut, false);
  assert.equal(page.text, text);
});

test('short echoes are scrubbed only at boundaries or after the redirect origin', async (t) => {
  const text = '"?v=2" (/?v=2) https://example.invalid/?v=2 ?v=20 https://example.invalid/?v=20';
  const page = await redirected(t, '?v=2', text);
  assert.equal(page.text, '"" (/) https://example.invalid/ ?v=20 https://example.invalid/?v=20');
});

test('relative redirect paths shrink in place while other URLs keep short values', async (t) => {
  const text = 'file?key=1234 https://unrelated.invalid/file?key=1234';
  const page = await redirected(t, 'file?key=1234', text);
  assert.ok(page.text.length <= text.length);
  assert.equal(page.text, 'file https://unrelated.invalid/file?key=1234');
});

test('short fragment echoes leave longer fragments and unrelated links intact', async (t) => {
  const text = '<#here> #here2 https://example.invalid/#here https://unrelated.invalid/#here';
  const page = await redirected(t, '#here', text);
  assert.equal(page.text, '<> #here2 https://example.invalid/ https://unrelated.invalid/#here');
});

test('a short echo before punctuation is scrubbed and a bare padded token counts as long', async (t) => {
  assert.equal((await redirected(t, '?v=2', 'see ?v=2. or ?v=2.5')).text, 'see . or ?v=2.5');
  t.mock.restoreAll();
  assert.equal((await redirected(t, '?YWJjZGVm=', 'a?YWJjZGVm=b')).text, 'ab');
});

test('one five-character value hides a mixed query inside other text', async (t) => {
  const page = await redirected(t, '?v=2&key=12345', 'a?v=2&key=12345b');
  assert.equal(page.text, 'ab');
});

test('long redirect values stay hidden even inside words, titles and metadata', async (t) => {
  const html = '<title>a?key=private</title><meta name="description" content="b?key=private#hidden!"><p>c?key=private!</p>';
  const page = await redirected(t, '?key=private#hidden', html, 'text/html');
  assert.doesNotMatch(JSON.stringify(page), /private|hidden/);
  assert.deepEqual([page.title, page.about, page.text], ['a', 'b!', 'c!']);
});

// [fork] A short date can also be part of a decimal calculation.
for (const [text, expected] of [
  ['3 * 10.25 - 10.15 + 3 = ?', 'context'],
  ['10.25 - 10.15 * 2?', 'context'],
  ['2 + 12.24 - 12.26?', 'context'],
  ['12.24 - 12.26 ÷ 2?', 'context'],
  ['12.24 - 12.26?', null],
  ['12/24-12/26 맞아?', null],
  ['12/24-12/26 - 2박 어때?', null],
  ['12.24 ~ 12.26?', null],
  ['12-24 - 12-26?', null],
  ['010-1234-5678 맞아?', null],
  ['5 - 3?', null],
]) {
  test(`auto boost for "${text}" is ${expected}`, () => {
    const router = new Router({ agents: { gemini: { boost: { model: 'test' } } } });
    const store = { byId: new Map(), after: () => [{ id: 1, from: 'user', text: `@Gemini ${text}` }] };
    assert.equal(router.decide('gemini', store, 0, 'auto')?.by ?? null, expected);
  });
}
