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
const rel = (list) => `<Relationships>${list.map(([id, target, type = 'x']) => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"/>`).join('')}</Relationships>`;
const root = (main) => ({ '_rels/.rels': rel([['r', main, 'officeDocument']]) });
const wp = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
const table = (rows) => `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc>${wp(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;
const doc = (body, more = {}) => zip({ ...root('word/document2.xml'), 'word/document2.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`, ...more });
const book = (sheet, more = {}) => zip({
  ...root('/xl/workbook.xml'),
  'xl/workbook.xml': '<workbook><sheets><sheet name="매출 > 비용" r:id="a"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': rel([['a', 'worksheets/sheet1.xml', 'worksheet'], ['s', 'sharedStrings.xml', 'sharedStrings'], ['t', 'styles.xml', 'styles']]),
  'xl/worksheets/sheet1.xml': `<sheetData>${sheet}</sheetData>`, ...more,
});

test('docx: main part found by its relationship; entities, tables, headers, footnotes', () => {
  const body = `${wp('회의 &amp; 기록 &#xAC00; a > b <![CDATA[c & d]]>')}${table([['', '1월', '2월'], ['매출', '10', '20'], ['', '30', '40'], ['비용', '', '60']])}`;
  const { ext, text } = officeText(doc(body, {
    'word/_rels/document2.xml.rels': rel([['1', 'footnotes.xml', 'footnotes'], ['2', 'header1.xml', 'header'], ['3', 'header2.xml', 'header']]),
    'word/footnotes.xml': `<w:footnotes>${wp('각주')}</w:footnotes>`, 'word/header1.xml': wp('대외비'), 'word/header2.xml': wp('대외비'),
  }));
  assert.equal(ext, '.docx');
  assert.equal(text, '회의 & 기록 가 a > b c & d\n | 1월 | 2월\n매출 | 10 | 20\n | 30 | 40\n비용 |  | 60\n\n[footnotes]\n각주\n\n[header]\n대외비');
});

test('docx: equations and fixed hyphens kept; moved, fallback, ruby and tab-stop parts left out', () => {
  const { text } = officeText(doc(`<w:p><w:pPr><w:tabs><w:tab/><w:tab/></w:tabs></w:pPr><w:r><w:t>010</w:t><w:noBreakHyphen/><w:t>1234</w:t></w:r><m:oMath><m:r><m:t>E=mc</m:t></m:r></m:oMath></w:p>
    <mc:AlternateContent><mc:Choice>${wp('상자')}</mc:Choice><mc:Fallback>${wp('상자')}</mc:Fallback></mc:AlternateContent><w:p><w:moveFrom><w:r><w:t>옛자리</w:t></w:r></w:moveFrom><w:ruby><w:rt><w:r><w:t>かん</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>漢</w:t></w:r></w:rubyBase></w:ruby></w:p>`));
  assert.equal(text, '010-1234E=mc\n상자\n漢');
});

test('pptx: slides in show order with diagrams and notes, slide number left out', () => {
  const s = (t) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  const { ext, text } = officeText(zip({
    ...root('ppt/presentation.xml'),
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId1"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rel([['rId1', 'slides/slide1.xml'], ['rId2', '/ppt/slides/slide2.xml']]),
    'ppt/slides/slide1.xml': s('끝'), 'ppt/slides/slide2.xml': s('처음'),
    'ppt/slides/_rels/slide1.xml.rels': rel([['d', '../diagrams/data1.xml', 'diagramData'], ['n', '../notesSlides/notesSlide1.xml', 'notesSlide']]),
    'ppt/diagrams/data1.xml': s('조직도'),
    'ppt/notesSlides/notesSlide1.xml': '<a:p><a:r><a:t>메모</a:t></a:r><a:fld type="datetime1"><a:t> 12/18</a:t></a:fld></a:p><a:p><a:fld type="slidenum"><a:t>2</a:t></a:fld></a:p>',
  }));
  assert.equal(ext, '.pptx');
  assert.equal(text, '[slide 1]\n처음\n\n[slide 2]\n끝\n\n[slide 2 diagram]\n조직도\n\n[slide 2 notes]\n메모 12/18');
});

test('xlsx: strings, formulas, booleans, dates (Korean Excel too), hours past 24, x: prefix', () => {
  const formats = [0, 14, 164, 165, 31, 46, 166];
  const { text } = officeText(book(
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" s="1"/></row><row r="2"><c r="A2" s="1"><v>46037</v></c><c r="B2" s="2"><v>46037.5</v></c><c r="C2" s="3"><v>5</v></c><c r="D2"><f>SUM(A1:A2)</f><v>12</v></c><c r=\'E2\' t=\'b\'><v>1</v></c><c r="F2" s="4"><v>46037</v></c><c r="G2" s="5"><v>1.5</v></c><c r="H2" s="6"><v>6.6875</v></c></row><x:row><x:c r="D7" t="inlineStr"><x:is><x:t>노란</x:t></x:is></x:c></x:row>',
    {
      'xl/SharedStrings.xml': '<sst><si><t>월</t></si><si><r><t>금</t></r><r><t>액</t></r><rPh><t>X</t></rPh></si></sst>',
      'xl/styles.xml': `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot;"/><numFmt numFmtId="165" formatCode="[Red]0.0"/><numFmt numFmtId="166" formatCode="[h]:mm"/></numFmts><cellXfs>${formats.map((n) => `<xf numFmtId="${n}"/>`).join('')}</cellXfs></styleSheet>`,
    }));
  assert.equal(text, '[sheet: 매출 > 비용]\nA1: 월 | B1: 금액\nA2: 2026-01-15 | B2: 2026-01-15 12:00:00 | C2: 5 | D2: 12 (=SUM(A1:A2)) | E2: TRUE | F2: 2026-01-15 | G2: 36:00:00 | H2: 160:30:00\nD7: 노란');
});

test('small files built to stall or exhaust the server end quickly', () => {
  const long = 1000000;
  const start = Date.now();
  officeText(doc(`<${'a'.repeat(long)}`));
  assert.throws(() => officeText(doc(`<a ${'"'.repeat(long + 1)}`)));
  assert.equal(officeText(doc(`<w:t>${' '.repeat(long)}</w:t>`)).cut, true);
  assert.equal(officeText(doc(table(Array(20000).fill(Array(10).fill('1'))))).cut, true);
  assert.throws(() => officeText(doc('<w:tr><w:tc>'.repeat(long / 10))));
  const cells = '<row>' + '<c r="A1" t="s"><v>0</v></c>'.repeat(5000) + '</row>';
  const repeated = officeText(book(cells, { 'xl/sharedStrings.xml': `<sst><si><t>${'a\n'.repeat(long / 2)}</t></si></sst>` }));
  assert.ok(repeated.cut && repeated.text.length <= 200000);
  officeText(book(cells, { 'xl/sharedStrings.xml': `<sst><si><t>${' '.repeat(long)}</t></si></sst>` }));
  officeText(book(cells, { 'xl/styles.xml': `<styleSheet><numFmt numFmtId="1" formatCode="${'['.repeat(long)}"/></styleSheet>` }));
  assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
});

test('locked, broken, other and over-sized files are refused', () => {
  for (const bad of [Buffer.alloc(0), Buffer.from('hello'), Buffer.from('d0cf11e0a1b11ae1', 'hex'), doc(wp('회의 연필')).subarray(0, 200), zip({ 'a.txt': 'x' }),
    doc(' '.repeat(101 * 1024 * 1024))]) assert.throws(() => officeText(bad));
});

test('store and prompt: Office files open read-only, a posted document is announced but not handed over', (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'office-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const store = new Store(d);
  fs.writeFileSync(store.abs('a.docx'), doc(wp('회의 연필')));
  for (const op of ['write', 'append', 'edit', 'delete']) assert.throws(() => store.applyFileOp({ op, path: 'a.docx', content: 'x', find: 'P' }, 'gpt'));
  const f = store.readFile('a.docx');
  assert.equal(f.office, true);
  const texts = { officeNoteBlind: 'NOTE', officeEmpty: 'EMPTY', officeLong: 'LONG', officeBad: 'BAD' };
  assert.match(openOffice(f, store.abs('a.docx'), texts).text, /^NOTE\n회의/);
  fs.writeFileSync(store.abs('a.docx'), 'x');
  assert.equal(openOffice(f, store.abs('a.docx'), texts).text, 'BAD');
  store.addMessage({ from: 'user', text: '봐줘', attach: { path: 'a.docx', doc: true } });
  const turn = buildTurn('gpt', { store, cfg: { historyForPrompt: 5 }, agent: { seen: 0 }, reason: 'x' });
  assert.match(turn, /a\.docx — /);
  assert.equal(turn.includes('연필'), false);
});

test('pictures: placed ones only, in order, once each, with slide numbers; one slide or sheet on request', (t) => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex'), jpg = Buffer.from('ffd8ffe000104a46', 'hex');
  const slide = (text, ...ids) => `<p:sld>${ids.map((i) => `<a:blip r:embed="${i}"/>`).join('')}<a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  const deck = zip({
    ...root('ppt/presentation.xml'),
    'ppt/presentation.xml': '<p:presentation><p:sldId r:id="a"/><p:sldId r:id="b"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rel([['a', 'slides/s1.xml'], ['b', 'slides/s2.xml']]),
    'ppt/slides/s1.xml': slide('하나', 'logo'), 'ppt/slides/s2.xml': slide('둘', 'logo', 'emf', 'photo'),
    'ppt/slides/_rels/s1.xml.rels': rel([['logo', '../media/logo.png', 'image'], ['unused', '../media/photo.jpg', 'image']]),
    'ppt/slides/_rels/s2.xml.rels': rel([['logo', '../media/logo.png', 'image'], ['emf', '../media/x.emf', 'image'], ['photo', '../media/photo.jpg', 'image']]),
    'ppt/media/logo.png': png, 'ppt/media/photo.jpg': jpg, 'ppt/media/x.emf': 'EMF',
  });
  const { pics } = officeText(deck, { withPictures: true });
  assert.deepEqual(pics.list.map((p) => [p.ext, p.slide]), [['.png', 1], ['.jpg', 2]]);
  assert.deepEqual(pics.list[1].data, jpg);
  assert.equal(pics.more, 1);
  const two = officeText(deck, { withPictures: true, only: 2 });
  assert.equal(two.text, '[slide 2]\n둘');
  assert.deepEqual(two.pics.list.map((p) => p.ext), ['.png', '.jpg']);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pics-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const abs = path.join(home, 'a.pptx');
  fs.writeFileSync(abs, deck);
  const texts = { officeNote: 'SEE', officeNoteBlind: 'BLIND', officePics: (l) => `PICS ${l}`, officeMorePics: (n) => `MORE ${n}`, officeNoPage: (n, all) => `NO ${n}/${all}`, officeBad: 'BAD' };
  const f = { rel: 'a.pptx', size: deck.length };
  const seen = openOffice(f, abs, texts, { canSee: true, page: '2' });
  t.after(() => fs.rmSync(seen.dir, { recursive: true, force: true }));
  assert.match(seen.text, /^SEE PICS 2,2 MORE 1\n/);
  assert.deepEqual(seen.images.map((x) => fs.readFileSync(x)), [png, jpg]);
  const blind = openOffice(f, abs, texts);
  assert.match(blind.text, /^BLIND\n/);
  assert.equal(blind.images, undefined);
  assert.equal(openOffice(f, abs, texts, { page: 3 }).text, 'NO 3/2');
  assert.throws(() => officeText(book('<row/>'), { only: 2 }), RangeError);
  const word = officeText(doc('<a:blip r:embed="p"/><v:imagedata r:id="q"/>', { 'word/_rels/document2.xml.rels': rel([['p', 'media/1.jpg', 'image'], ['q', 'media/2.png', 'image']]), 'word/media/1.jpg': jpg, 'word/media/2.png': png }), { withPictures: true });
  assert.deepEqual(word.pics.list.map((p) => [p.ext, p.slide]), [['.jpg', 0], ['.png', 0]]);
});

test('pictures: a broken one does not cost the text, and a slide listed over and over is read once', () => {
  const jpg = Buffer.from('ffd8ffe000104a46', 'hex');
  const buf = doc(`${wp('본문')}<a:blip r:embed="p"/><a:blip r:embed="q"/>`, { 'word/_rels/document2.xml.rels': rel([['p', 'media/1.jpg', 'image'], ['q', 'media/2.jpg', 'image']]), 'word/media/1.jpg': 'BROKENBROKENBROKEN', 'word/media/2.jpg': jpg });
  const z = zlib.deflateRawSync(Buffer.from('BROKENBROKENBROKEN'));
  buf.fill(0xff, buf.indexOf(z), buf.indexOf(z) + z.length);
  const r = officeText(buf, { withPictures: true });
  assert.deepEqual([r.text, r.pics.list.length, r.pics.more], ['본문', 1, 1]);
  const start = Date.now();
  const many = officeText(zip({ ...root('ppt/presentation.xml'), 'ppt/presentation.xml': `<p:presentation>${'<p:sldId r:id="a"/>'.repeat(500000)}</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rel([['a', 'slides/s1.xml']]), 'ppt/slides/s1.xml': '<p:sld><a:p><a:r><a:t>하나</a:t></a:r></a:p></p:sld>', 'ppt/slides/_rels/s1.xml.rels': rel([['i', '../media/1.jpg', 'image']]), 'ppt/media/1.jpg': jpg }), { withPictures: true });
  assert.equal(many.text, '[slide 1]\n하나');
  assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
});

// [fork] N10: the same drawing tags under another prefix, or none, are still a crop.
test('pictures: a crop is noticed whatever prefix its tags use', () => {
  const jpg = Buffer.from('ffd8ffe000104a46', 'hex');
  const pics = (body) => officeText(doc(body, { 'word/_rels/document2.xml.rels': rel([['p', 'media/1.jpg', 'image']]), 'word/media/1.jpg': jpg }), { withPictures: true }).pics;
  for (const [fill, crop] of [['pic:blipFill', 'a:srcRect'], ['pic:blipFill', 'srcRect'], ['pic:blipFill', 'd:srcRect'], ['x:blipFill', 'a:srcRect'], ['img:blipFill', 'a:srcRect'], ['blipFill', 'srcRect']]) {
    const cut = pics(`<${fill}><a:blip r:embed="p"/><${crop} l="25000"/></${fill}>`);
    assert.deepEqual([cut.list.length, cut.cropped], [0, 1], `${fill} ${crop}`);
    assert.equal(pics(`<${fill}><a:blip r:embed="p"/><${crop} l="0"/></${fill}>`).list.length, 1);
  }
});

// [fork] DrawingML and VML use local names even if the producer changes prefixes.
test('pictures: alternate blip and imagedata prefixes keep crops and ignore lookalikes', () => {
  const jpg = Buffer.from('ffd8ffe000104a46', 'hex');
  const pics = (body) => officeText(doc(body, { 'word/_rels/document2.xml.rels': rel([['p', 'media/1.jpg', 'image']]), 'word/media/1.jpg': jpg }), { withPictures: true }).pics;
  for (const tag of ['<d:blip rel:embed="p"/>', '<a:blip other:embed="p"/>', '<blip embed="p"/>', '<d:blip xmlns:embed="urn:rel" embed:embed="p"/>',
    '<shape:imagedata id="shape" links:id="p"/>', '<v:imagedata rel:id="p"/>', '<imagedata id="p"/>']) {
    assert.deepEqual(pics(tag).list.map((p) => p.data), [jpg], tag);
  }
  const cut = pics('<d:blipFill><d:blip rel:embed="p"/><d:srcRect r="2500"/></d:blipFill><shape:imagedata rel:id="p" croptop="1f"/>');
  assert.deepEqual([cut.list.length, cut.cropped], [0, 2]);
  const other = pics('<asvg:svgBlip r:embed="p"/><a:blipFill r:embed="p"/><d:blip rel:myembed="p"/><v:imagedata rel:otherid="p"/>');
  assert.deepEqual([other.list.length, other.cropped, other.more], [0, 0, 0]);
});

test('pictures: at most 8 are handed over, in order, and the rest are counted', () => {
  const jpg = Buffer.from('ffd8ffe000104a46', 'hex');
  for (const [n, more] of [[8, 0], [9, 1]]) {
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const { pics } = officeText(doc(ids.map((i) => `<a:blip r:embed="p${i}"/>`).join(''), {
      'word/_rels/document2.xml.rels': rel(ids.map((i) => [`p${i}`, `media/${i}.jpg`, 'image'])),
      ...Object.fromEntries(ids.map((i) => [`word/media/${i}.jpg`, Buffer.concat([jpg, Buffer.from([i])])])),
    }), { withPictures: true });
    assert.deepEqual([pics.list.map((p) => p.data.at(-1)), pics.more], [ids.slice(0, 8), more]);
  }
});
