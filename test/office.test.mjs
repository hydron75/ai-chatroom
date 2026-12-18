// [fork] Offline tests for Word / Excel / PowerPoint reading (lib/office.mjs). Files are built here.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { assertNoBlockedCalls } from '../test-support/gemini-offline-guard.mjs';
const { officeText, openOffice } = await import('../lib/office.mjs');
const { Store } = await import('../lib/store.mjs');
const { buildTurn } = await import('../lib/prompt.mjs');
afterEach(assertNoBlockedCalls);

// A minimal zip; crc is left 0 because the reader does not check it.
function zip(files) {
  const body = [], dir = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const n = Buffer.from(name), z = zlib.deflateRawSync(Buffer.from(content));
    const l = Buffer.alloc(30), c = Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(8, 8); l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(z.length, 20);
    c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    body.push(l, n, z); dir.push(c, n);
    at += 30 + n.length + z.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 10);
  e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...body, d, e]);
}
const rel = (list) => `<Relationships>${list.map(([id, t]) => `<Relationship Id="${id}" Target="${t}"/>`).join('')}</Relationships>`;
const wp = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
const DOCX = { 'word/document.xml': `<w:document><w:body>${wp('회의 &amp; 기록 &#xAC00;')}<w:tbl><w:tr><w:tc>${wp('품목')}</w:tc><w:tc>${wp('수량')}</w:tc></w:tr><w:tr><w:tc>${wp('연필')}</w:tc><w:tc>${wp('37')}</w:tc></w:tr></w:tbl><mc:AlternateContent><mc:Choice>${wp('상자')}</mc:Choice><mc:Fallback>${wp('상자')}</mc:Fallback></mc:AlternateContent></w:body></w:document>`, 'word/footnotes.xml': `<w:footnotes>${wp('각주')}</w:footnotes>` };

test('docx: paragraphs, entities, tables and footnotes; fallback copies are not repeated', () => {
  assert.deepEqual(officeText(zip(DOCX)), { ext: '.docx', text: '회의 & 기록 가\n품목 | 수량\n연필 | 37\n상자\n\n[footnotes]\n각주' });
});

test('pptx: slides in show order with their notes, slide number left out', () => {
  const s = (t) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  const { text } = officeText(zip({
    'ppt/presentation.xml': '<p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst>',
    'ppt/_rels/presentation.xml.rels': rel([['rId1', 'slides/slide1.xml'], ['rId2', '/ppt/slides/slide2.xml']]),
    'ppt/slides/slide1.xml': s('끝'), 'ppt/slides/slide2.xml': s('처음'),
    'ppt/slides/_rels/slide1.xml.rels': rel([['r', '../notesSlides/notesSlide1.xml']]),
    'ppt/notesSlides/notesSlide1.xml': '<a:p><a:r><a:t>메모</a:t></a:r></a:p><a:p><a:fld><a:t>2</a:t></a:fld></a:p>',
  }));
  assert.equal(text, '[slide 1]\n처음\n\n[slide 2]\n끝\n[slide 2 notes]\n메모');
});

test('xlsx: sheet names, shared and inline strings, formulas, dates, booleans, x: prefix', () => {
  const { text } = officeText(zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="매출 &amp; 비용" r:id="a"/><sheet name="둘" r:id="b"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rel([['a', 'worksheets/sheet1.xml'], ['b', 'worksheets/sheet2.xml']]),
    'xl/sharedStrings.xml': '<sst><si><t>월</t></si><si><r><t>금</t></r><r><t>액</t></r><rPh><t>X</t></rPh></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot;"/><numFmt numFmtId="165" formatCode="[Red]0.0"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" s="1"/></row><row r="2"><c r="A2" s="1"><v>46037</v></c><c r="B2" s="2"><v>46037.5</v></c><c r="C2" s="3"><v>5</v></c><c r="D2"><f>SUM(A1:A2)</f><v>12</v></c><c r="E2" t="b"><v>1</v></c></row></sheetData>',
    'xl/worksheets/sheet2.xml': '<x:sheetData><x:row><x:c r="D7" t="inlineStr"><x:is><x:t>노란</x:t></x:is></x:c></x:row></x:sheetData>',
  }));
  assert.equal(text, '[sheet: 매출 & 비용]\nA1: 월 | B1: 금액\nA2: 2026-01-15 | B2: 2026-01-15 12:00:00 | C2: 5 | D2: 12 (=SUM(A1:A2)) | E2: TRUE\n\n[sheet: 둘]\nD7: 노란');
});

test('locked, broken, other and over-sized files are refused', () => {
  for (const bad of [Buffer.alloc(0), Buffer.from('hello'), Buffer.from('d0cf11e0a1b11ae1', 'hex'), zip(DOCX).subarray(0, 200), zip({ 'a.txt': 'x' }),
    zip({ 'word/document.xml': Buffer.alloc(31 * 1024 * 1024, 32) })]) assert.throws(() => officeText(bad));
});

test('store and prompt: Office files open read-only, a posted document is announced but not handed over', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'office-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const store = new Store(d);
  fs.writeFileSync(store.abs('a.docx'), zip(DOCX));
  for (const op of ['write', 'append', 'edit', 'delete']) assert.throws(() => store.applyFileOp({ op, path: 'a.docx', content: 'x', find: 'P' }, 'gpt'));
  const f = store.readFile('a.docx');
  assert.equal(f.office, true);
  const texts = { officeNote: 'NOTE', officeEmpty: 'EMPTY', officeBad: 'BAD' };
  assert.match(openOffice(f, store.abs('a.docx'), texts).text, /^NOTE\n회의/);
  fs.writeFileSync(store.abs('a.docx'), 'x');
  assert.equal(openOffice(f, store.abs('a.docx'), texts).text, 'BAD');
  store.addMessage({ from: 'user', text: '봐줘', attach: { path: 'a.docx', doc: true } });
  const turn = buildTurn('gpt', { store, cfg: { historyForPrompt: 5 }, agent: { seen: 0 }, reason: 'x' });
  assert.match(turn, /a\.docx — /);
  assert.equal(turn.includes('연필'), false);
});
