// [fork] Keep parser regressions offline and isolate slow PDF inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import https from 'node:https';
import { Readable } from 'node:stream';
import { domainToASCII } from 'node:url';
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

test('R21: pdfPages rejects a file cut off inside a page that follows complete ones', () => {
  assert.equal(pdfPages(pdf(obj(1, '<</Type/Page>>'), '2 0 obj <</Type/Page>>')), 0);
  assert.equal(pdfPages(pdf(pages, '51 0 obj <</Type/Page>>\n')), 0);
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

test('R20: a long fragment is hidden inside words, and a fragment shared in chat is kept', async (t) => {
  const page = await redirected(t, '#private', 'word#private! [#private2]');
  assert.doesNotMatch(page.text, /private/);
  t.mock.restoreAll();
  let first = true;
  t.mock.method(https, 'get', (url, opts, respond) => {
    const res = Readable.from([Buffer.from('open doc?pin=1234#read now')]);
    res.statusCode = first ? 302 : 200;
    res.headers = first ? { location: 'doc?pin=1234#read' } : { 'content-type': 'text/plain' };
    first = false;
    respond(res);
    return res;
  });
  const shared = await readLink('https://example.invalid/go#read');
  assert.deepEqual([shared.url, shared.text], ['https://example.invalid/doc#read', 'open doc#read now']);
});

// [fork] R12: "&" and "#" end a short value, and the host may be written in other ways.
test('R12: short redirect values are hidden before a fragment, another parameter or an escaped ampersand', async (t) => {
  const hide = async (text, type) => {
    const page = await redirected(t, '/go?pin=1234', text, type);
    t.mock.restoreAll();
    return page;
  };
  for (const at of ['https://example.invalid', 'http://EXAMPLE.invalid:443', '//example.invalid', 'example.invalid', '']) {
    for (const rest of ['#view', '&lang=en', '&amp;lang=en', '&#38;lang=en', '&quot;', '']) {
      const page = await hide(`see ${at}/go?pin=1234${rest} END`);
      assert.equal(page.text, `see ${at}/go${rest} END`);
    }
  }
  const html = `<title>https://example.invalid/go?pin=1234#view</title>
    <meta name="description" content="https://example.invalid/go?pin=1234&amp;lang=en"><p>/go?pin=1234&amp;lang=en</p>`;
  assert.doesNotMatch(JSON.stringify(await hide(html, 'text/html')), /1234/);
  const other = 'https://notexample.invalid/go?pin=1234#view /go?pin=12345 https://unrelated.invalid/go?pin=1234&a=1 /go?pin=1234.5';
  assert.equal((await hide(other)).text, other);
});

function hops(t, locations, content) {
  t.mock.method(https, 'get', (url, opts, respond) => {
    const res = Readable.from([Buffer.from(content)]);
    const location = locations.shift();
    res.statusCode = location ? 302 : 200;
    res.headers = location ? { location } : { 'content-type': 'text/plain' };
    respond(res);
    return res;
  });
  return readLink('https://example.invalid/');
}

test('R12: a short value stays hidden after a further redirect', async (t) => {
  const page = await hops(t, ['?pin=1234', '/done'], 'https://example.invalid/?pin=1234#view');
  assert.equal(page.text, 'https://example.invalid/#view');
});

test('N12: parameters added by a later relative redirect are removed with the full address', async (t) => {
  for (const key of ['1234', 'abcde']) {
    for (const [written, clean] of [['https://other.invalid', 'https://other.invalid'], ['https://OTHER.invalid', 'https://OTHER.invalid']]) {
      const page = await hops(t, [`${written}/file?key=${key}`, `?key=${key}&sig=private`],
        `${written}/file?key=${key}&sig=private and ${written}/file?key=${key}&amp;sig=private`);
      assert.equal(page.text, `${clean}/file and ${clean}/file`);
      t.mock.restoreAll();
    }
  }
});

test('N12: repeated redirects do not multiply the work on a large page', async (t) => {
  let passes = 0;
  const replaceAll = String.prototype.replaceAll;
  t.mock.method(String.prototype, 'replaceAll', function (...args) { if (this.length > 1000) passes++; return replaceAll.apply(this, args); });
  const text = 'e/?a#b '.repeat(1000) + '&amp; &#38; &#038; &#x26;';
  assert.equal((await hops(t, Array(5).fill('?a#b'), text)).text, text); // short, and part of another address
  assert.ok(passes <= 10, `${passes} passes`);
});

test('N13: added parameters are hidden when the page shows a non-ASCII address decoded', async (t) => {
  const at = '/' + encodeURIComponent('한글');
  for (const [query, shown] of [['?key=private', '?key=private'], ['?pin=1234', '?pin=1234#view'], [`?q=${encodeURIComponent('비밀')}`, '?q=비밀']]) {
    const page = await redirected(t, at + query, `(https://example.invalid/한글${shown}) https://example.invalid${at}${query}`);
    assert.equal(page.text, `(https://example.invalid/한글${shown.includes('#') ? '#view' : ''}) https://example.invalid${at}`);
    t.mock.restoreAll();
  }
  const mixed = `${at}?q=비밀번호 /한글?q=${encodeURIComponent('비밀번호')}`; // only one half decoded
  assert.equal((await redirected(t, `${at}?q=${encodeURIComponent('비밀번호')}`, mixed)).text, `${at} /한글`);
  t.mock.restoreAll();
  const other = 'https://unrelated.invalid/x?q=비밀번호';
  assert.equal((await redirected(t, `?q=${encodeURIComponent('비밀')}`, other)).text, other);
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
  ['12.24-12.26 - 2박 어때?', null], // [fork] R18
  ['12.24-12.26 / 2명 예약 가능해?', null],
  ['12.30 - 01.02 - 3박 어때?', null],
  ['12.24 - 12.26 / 2 people?', null],
  ['12.24-12.26 - 2泊できる?', null],
  ['3 * 10.25 - 10.15 - 2명?', 'context'],
  ['12.24 - 12.26 - 2?', 'context'],
  ['12.24 - 12.26 * 2명?', 'context'],
]) {
  test(`auto boost for "${text}" is ${expected}`, () => {
    const router = new Router({ agents: { gemini: { boost: { model: 'test' } } } });
    const store = { byId: new Map(), after: () => [{ id: 1, from: 'user', text: `@Gemini ${text}` }] };
    assert.equal(router.decide('gemini', store, 0, 'auto')?.by ?? null, expected);
  });
}

test('added parameters are hidden when the page shows an international host decoded', async (t) => {
  const page = await redirected(t, `https://${domainToASCII('한글.invalid')}/go?pin=1234`, 'https://한글.invalid/go?pin=1234');
  assert.equal(page.text, 'https://한글.invalid/go');
});

test('added parameters are hidden whichever way the page writes the ampersand between them', async (t) => {
  for (const amp of ['&', '&amp;', '&#38;', '&#038;', '&#x26;']) {
    const page = await redirected(t, '/go?user=kim&ticket=FAKE01', `/go?user=kim${amp}ticket=FAKE01`);
    assert.equal(page.text, '/go', amp);
    t.mock.restoreAll();
  }
});
