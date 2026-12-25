// [fork] Text of a .docx / .xlsx / .pptx, so every member reads the same thing. Sent as files,
// Claude refuses all three and others dropped Word tables or slide notes (live check 2026-12-18).
// Pictures in Word and PowerPoint come along for members that can see; charts and drawn shapes
// are not read. No library: the files are zips of XML.
// It runs on the room's only thread, so everything here is linear in the input and the output is
// capped: a tiny file can unpack to gigabytes, or repeat one long string in thousands of cells.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { officeCroppedPics } from './i18n.mjs'; // [fork]

export const OFFICE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_UNZIPPED = 100 * 1024 * 1024;
const MAX_TEXT = 200000; // characters; members get 60,000 of them at most
const MAX_NESTING = 20; // tables inside table cells
const MAX_PICTURES = 8; // per open
const MAX_PICTURE_BYTES = 3.5 * 1024 * 1024; // each; the strictest API takes 5 MB after base64

// The zip as {has(name), read(name), bytes(name)}; throws for anything that is not a plain zip.
// Part names are case-insensitive in Office files.
function unzip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && end > buf.length - 65558 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) throw new Error('not a zip');
  const files = new Map();
  let p = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const nameLen = buf.readUInt16LE(p + 28);
    files.set(buf.toString('utf8', p + 46, p + 46 + nameLen).toLowerCase(),
      { method: buf.readUInt16LE(p + 10), size: buf.readUInt32LE(p + 20), local: buf.readUInt32LE(p + 42) });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  let budget = MAX_UNZIPPED;
  return {
    has: (name) => files.has(String(name).toLowerCase()),
    read(name) {
      const out = this.bytes(name);
      return out.toString(out[0] === 0xff && out[1] === 0xfe ? 'utf16le' : 'utf8');
    },
    bytes(name) {
      const { method, size, local } = files.get(name.toLowerCase());
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error('unknown zip method');
      const out = method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, budget) }) : raw;
      budget -= out.length;
      if (budget < 0) throw new Error('unpacks too big');
      return out;
    },
  };
}

const unescape = (s) => (s.includes('&') ? s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (m, hex, dec, name) => {
  if (name) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name.toLowerCase()];
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
}) : s);
const attrRe = new Map();
function attr(attrs, name) {
  if (!attrRe.has(name)) attrRe.set(name, new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)')`));
  const m = attrRe.get(name).exec(attrs);
  return m ? unescape(m[1] ?? m[2]) : '';
}

// Walks the XML once: open(tag, attrs) / close(tag) / text(string). <a/> is an open and a close.
// Returning false from open stops the walk.
function walk(xml, { open = () => {}, close = () => {}, text = () => {} }) {
  const stop = /[>"']/g;
  let at = 0;
  while (at < xml.length) {
    const lt = xml.indexOf('<', at);
    if (lt !== at) text(unescape(xml.slice(at, lt < 0 ? xml.length : lt)));
    if (lt < 0) return;
    const special = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']].find(([s]) => xml.startsWith(s, lt));
    if (special) {
      const e = xml.indexOf(special[1], lt + special[0].length);
      if (e < 0) throw new Error('broken XML');
      if (special[1] === ']]>') text(xml.slice(lt + 9, e));
      at = e + special[1].length;
      continue;
    }
    // The end of the tag, past any ">" inside a quoted attribute.
    let gt = -1;
    stop.lastIndex = lt + 1;
    for (let m = stop.exec(xml); m; m = stop.exec(xml)) {
      if (m[0] === '>') { gt = m.index; break; }
      const q = xml.indexOf(m[0], m.index + 1);
      if (q < 0) break;
      stop.lastIndex = q + 1;
    }
    if (gt < 0) throw new Error('broken XML');
    at = gt + 1;
    const body = xml.slice(lt + 1, gt);
    const tag = /^\/?([^\s/]*)/.exec(body)[1].replace(/^x:/, ''); // some programs write <x:c> for <c>
    if (body[0] === '/') close(tag);
    else {
      if (open(tag, body.slice(tag.length)) === false) return;
      if (body.endsWith('/')) close(tag);
    }
  }
}

// Collects the result and stops the reading once there is enough.
const FULL = new Error('enough text');
class Out {
  constructor() { this.parts = []; this.size = 0; }
  count(n) { this.size += n; if (this.size > MAX_TEXT) throw FULL; }
  add(s) { this.parts.push(s); this.count(s.length); }
}

const tidy = (s) => {
  const lines = s.split('\n').map((l) => l.trimEnd());
  return lines.filter((l, i) => l || lines[i - 1]).join('\n').trim();
};
const oneLine = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean).join(' ');

// Read but not shown: the old-app copy of a text box, the place a tracked move left, the
// reading aid over Japanese text, tab-stop settings, and the slide number.
const SKIP = new Set(['mc:Fallback', 'w:moveFrom', 'w:rt', 'w:tabs']);

// Adds the paragraphs of Word (w:) or PowerPoint (a:) XML; a table row becomes "cell | cell".
function paragraphs(xml, out, head = '') {
  const top = [];
  const cells = []; // open table cells, innermost last: {text: [], row}
  const rows = []; // open table rows: [cell text]
  let on = false, skip = '', depth = 0;
  const put = (s) => { out.count(s.length); (cells.at(-1) || top).push(s); };
  const finish = () => {
    while (cells.length) { const c = cells.pop(); (cells.at(-1) || top).push(`${[...(rows.pop() || []), oneLine(c.join(''))].join(' | ')}\n`); }
    const s = tidy(top.join(''));
    if (s) out.parts.push(`${head}${s}\n\n`);
  };
  try {
    out.count(head.length);
    walk(xml, {
      open(tag, a) {
        if (skip) { if (tag === skip) depth++; return; }
        if (SKIP.has(tag) || (tag === 'a:fld' && attr(a, 'type') === 'slidenum')) { skip = tag; depth = 1; return; }
        const t = tag.replace(/^[wam]:/, '');
        if (t === tag) return;
        if (t === 't') on = true;
        else if (t === 'tr') { rows.push([]); if (rows.length > MAX_NESTING) throw new Error('tables too deep'); }
        else if (t === 'tc') { cells.push([]); if (cells.length > MAX_NESTING) throw new Error('tables too deep'); }
        else if (tag === 'w:tab') put('\t');
        else if (t === 'br' || tag === 'w:cr') put('\n');
        else if (tag === 'w:noBreakHyphen') put('-');
      },
      close(tag) {
        if (skip) { if (tag === skip && --depth === 0) skip = ''; return; }
        const t = tag.replace(/^[wam]:/, '');
        if (t === tag) return;
        if (t === 't') on = false;
        else if (t === 'tc' && cells.length) { const c = oneLine(cells.pop().join('')); out.count(3); rows.at(-1)?.push(c); }
        else if (t === 'tr' && rows.length) put(`${rows.pop().join(' | ')}\n`);
        else if (tag === 'w:p' || tag === 'a:p') put('\n');
      },
      text(s) { if (on && !skip) put(s); },
    });
  } catch (e) {
    if (e === FULL) finish();
    throw e;
  }
  finish();
}

// Relationships of a part: [{id, type, path inside the zip}]. part '' is the whole file.
function rels(zip, part) {
  const dir = path.posix.dirname(part);
  const name = path.posix.join(dir, '_rels', `${path.posix.basename(part)}.rels`);
  const list = [];
  if (zip.has(name)) walk(zip.read(name), { open(tag, a) {
    if (tag !== 'Relationship') return;
    const target = attr(a, 'Target');
    list.push({ id: attr(a, 'Id'), type: attr(a, 'Type').split('/').pop(), path: target.startsWith('/') ? target.slice(1) : path.posix.join(dir, target) });
  } });
  return list.filter((r) => zip.has(r.path));
}

function docx(zip, main, xml, out) {
  paragraphs(xml, out);
  const seen = new Set();
  for (const r of rels(zip, main)) {
    if (!['header', 'footer', 'footnotes', 'endnotes', 'comments', 'diagramData'].includes(r.type)) continue;
    const before = out.parts.length;
    paragraphs(zip.read(r.path), out, `[${r.type}]\n`);
    // Word keeps one header per section and they mostly say the same.
    if (out.parts.length > before && seen.has(out.parts.at(-1))) out.parts.pop();
    else seen.add(out.parts.at(-1));
  }
}

function slidesOf(zip, main, xml) {
  const at = new Map(rels(zip, main).map((r) => [r.id, r.path]));
  const slides = [];
  walk(xml, { open(tag, a) { if (tag === 'p:sldId') slides.push(at.get(attr(a, 'r:id'))); } });
  return [...new Set(slides.filter(Boolean))]; // a crafted file can list one slide a million times
}

// only: one slide or sheet number, 0 = all.
function pptx(zip, main, xml, out, only) {
  const slides = slidesOf(zip, main, xml);
  if (only > slides.length) throw new RangeError(slides.length);
  slides.forEach((s, i) => {
    if (only && only !== i + 1) return;
    out.add(`[slide ${i + 1}]\n`);
    paragraphs(zip.read(s), out);
    for (const r of rels(zip, s)) {
      if (r.type === 'diagramData') paragraphs(zip.read(r.path), out, `[slide ${i + 1} diagram]\n`);
      else if (r.type === 'notesSlide') paragraphs(zip.read(r.path), out, `[slide ${i + 1} notes]\n`);
    }
  });
}

// Cell style number -> 'date', 'elapsed' ([h]:mm, which may pass 24 hours) or ''.
// 27-36 and 50-58 are the date formats of Korean, Japanese and Chinese Excel.
function numberKinds(xml) {
  const custom = new Map();
  const kinds = [];
  let inXfs = false;
  walk(xml, {
    open(tag, a) {
      if (tag === 'numFmt') {
        const code = attr(a, 'formatCode').slice(0, 255);
        custom.set(attr(a, 'numFmtId'), /\[(h+|m+|s+)\]/i.test(code) ? 'elapsed' : /[ymdhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\.|_./g, '')) ? 'date' : '');
      } else if (tag === 'cellXfs') inXfs = true;
      else if (tag === 'xf' && inXfs) {
        const id = attr(a, 'numFmtId');
        const n = Number(id);
        kinds.push(custom.get(id) ?? (n === 46 ? 'elapsed' : (n >= 14 && n <= 22) || (n >= 27 && n <= 36) || n === 45 || n === 47 || (n >= 50 && n <= 58) ? 'date' : ''));
      }
    },
    close(tag) { if (tag === 'cellXfs') inXfs = false; },
  });
  return kinds;
}
function excelTime(v, kind, from1904) {
  const n = Number(v);
  if (v === '' || !(n >= 0)) return v;
  const secs = Math.round(n * 86400);
  if (kind === 'elapsed') return `${Math.floor(secs / 3600)}:${String(Math.floor(secs / 60) % 60).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
  const d = new Date(Date.UTC(1899, 11, 30) + (secs + (from1904 ? 1462 * 86400 : 0)) * 1000);
  if (Number.isNaN(d.getTime())) return v;
  const iso = d.toISOString();
  return n < 1 ? iso.slice(11, 19) : secs % 86400 ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function xlsx(zip, main, xml, out, only) {
  const parts = rels(zip, main);
  const sheets = [];
  let from1904 = false;
  walk(xml, { open(tag, a) {
    if (tag === 'sheet') sheets.push({ name: attr(a, 'name'), part: parts.find((r) => r.id === attr(a, 'r:id'))?.path });
    else if (tag === 'workbookPr') from1904 = /^(1|true)$/.test(attr(a, 'date1904'));
  } });
  const part = (type) => { const r = parts.find((x) => x.type === type); return r ? zip.read(r.path) : ''; };
  // Shared strings: one per <si>, without the reading aid (<rPh>) of Japanese text.
  const strings = [];
  let si = [], on = false, ph = false;
  walk(part('sharedStrings'), {
    open(tag) { if (tag === 'si') si = []; else if (tag === 'rPh') ph = true; else if (tag === 't') on = !ph; },
    close(tag) { if (tag === 'rPh') ph = false; else if (tag === 't') on = false; else if (tag === 'si') strings.push(oneLine(si.join(''))); },
    text(s) { if (on) si.push(s); },
  });
  const kinds = numberKinds(part('styles'));
  if (only > sheets.length) throw new RangeError(sheets.length);
  for (const [i, s] of sheets.entries()) {
    if (!s.part || (only && only !== i + 1)) continue;
    out.add(`[sheet: ${s.name}]\n`);
    let filled = false, c = null, field = '';
    walk(zip.read(s.part), {
      open(tag, a) {
        if (tag === 'row') filled = false;
        else if (tag === 'c') c = { ref: attr(a, 'r'), type: attr(a, 't'), style: attr(a, 's'), v: [], f: [] };
        else if (tag === 'rPh') ph = true;
        else if (tag === 'v' || tag === 't') field = 'v';
        else if (tag === 'f') field = 'f';
      },
      close(tag) {
        if (tag === 'v' || tag === 't' || tag === 'f') field = '';
        else if (tag === 'rPh') ph = false;
        else if (tag === 'c' && c) {
          const raw = c.v.join(''), f = c.f.join('');
          const kind = !c.type || c.type === 'n' ? kinds[c.style || 0] : '';
          const v = c.type === 's' ? strings[raw] ?? '' : c.type === 'b' ? (raw === '1' ? 'TRUE' : 'FALSE') : kind ? excelTime(raw, kind, from1904) : oneLine(raw);
          if (v !== '' || f) { out.add(`${filled ? ' | ' : ''}${c.ref ? `${c.ref}: ` : ''}${v}${f ? ` (=${f})` : ''}`); filled = true; }
          c = null;
        } else if (tag === 'row' && filled) out.add('\n');
      },
      text(x) { if (c && field && !ph) c[field].push(x); },
    });
    out.add('\n');
  }
}

const PICTURE_TYPES = [['.png', /^\x89PNG/], ['.jpg', /^\xff\xd8\xff/], ['.gif', /^GIF8/], ['.webp', /^RIFF[^]{4}WEBP/]];

// [fork] Prefer a qualified relationship over a VML element's own id.
const pictureAttrs = /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
function pictureId(attrs, local) {
  let bare = '';
  for (const [, name, dq, sq] of attrs.matchAll(pictureAttrs)) {
    if (name.startsWith('xmlns:')) continue; // [fork] prefix declaration
    if (name.endsWith(':' + local)) return unescape(dq ?? sq);
    if (name === local) bare = unescape(dq ?? sq);
  }
  return bare;
}

// [fork] Allow spaces around '=' and zero values in percent or VML fixed-point notation.
function hasCrop(attrs, sides) {
  for (const [, name, dq, sq] of attrs.matchAll(pictureAttrs)) { // [fork]
    if (sides.includes(name) && Number(unescape(dq ?? sq).trim().replace(/[f%]$/i, '')) !== 0) return true;
  }
  return false;
}

// The pictures placed in a document or on its slides, in order: {list: [{ext, data, slide}], more, cropped}.
// more = pictures left out: too many, too big, or a format the members can't see (EMF, WMF).
function pictures(zip, kind, main, xml, only) {
  const list = [];
  let more = 0, cropped = 0; // [fork]
  const seen = new Set(); // a logo repeated on every slide counts once
  const parts = kind === 'presentation' ? slidesOf(zip, main, xml) : [main];
  parts.forEach((part, i) => {
    if (kind === 'presentation' && only && only !== i + 1) return;
    const at = new Map(rels(zip, part).filter((r) => r.type === 'image').map((r) => [r.id, r.path]));
    if (!at.size) return;
    // [fork] A crop applies to this placement only. A later use may show the whole picture.
    function add(p, isCropped) {
      if (!p) return;
      if (isCropped) { cropped++; return; }
      if (seen.has(p)) return;
      seen.add(p);
      if (list.length >= MAX_PICTURES) { more++; return; }
      let data;
      try { data = zip.bytes(p); } catch { more++; return; } // a broken picture must not cost the text
      const ext = PICTURE_TYPES.find(([, re]) => re.test(data.toString('latin1', 0, 12)))?.[0];
      if (ext && data.length <= MAX_PICTURE_BYTES) list.push({ ext, data, slide: kind === 'presentation' ? i + 1 : 0 });
      else more++;
    }
    // [fork] The source rectangle normally follows the blip in the same fill.
    let fill = null;
    walk(part === main ? xml : zip.read(part), {
      open(tag, a) {
        // [fork] Any prefix: a file may name the same tags differently, and a missed crop would send the hidden part.
        if (/(?:^|:)blipFill$/.test(tag)) fill = { tag }; // [fork] a:blipFill: shape and background fills
        else if (/(?:^|:)blip$/.test(tag)) { // [fork]
          const p = at.get(pictureId(a, 'embed')); // [fork]
          if (fill) fill.path = p;
          else add(p);
        } else if (fill && /(?:^|:)srcRect$/.test(tag)) fill.cropped ||= hasCrop(a, ['l', 't', 'r', 'b']);
        else if (/(?:^|:)imagedata$/.test(tag)) add(at.get(pictureId(a, 'id')), hasCrop(a, ['cropleft', 'croptop', 'cropright', 'cropbottom'])); // [fork]
      },
      close(tag) {
        if (tag !== fill?.tag) return;
        add(fill.path, fill.cropped);
        fill = null;
      },
    });
  });
  return { list, more, cropped };
}

const KINDS = { document: ['.docx', docx], workbook: ['.xlsx', xlsx], presentation: ['.pptx', pptx] };

// {ext, text, cut} by what is inside the file, not by its name. cut: there was more than MAX_TEXT.
// Throws for a password-protected file (not a zip then), an old .doc/.xls/.ppt, a broken file, or
// one that unpacks too big; a RangeError (message = how many there are) when `only` is past the end.
export function officeText(buf, { only = 0, withPictures = false } = {}) {
  const zip = unzip(buf);
  const main = rels(zip, '').find((r) => r.type === 'officeDocument')?.path;
  if (!main) throw new Error('not an Office file');
  const xml = zip.read(main);
  let root = '';
  walk(xml, { open(tag) { root = tag.replace(/^.*:/, ''); return false; } });
  if (!Object.hasOwn(KINDS, root)) throw new Error('not an Office file');
  const [ext, read] = KINDS[root];
  const out = new Out();
  let cut = false;
  try { read(zip, main, xml, out, only); } catch (e) { if (e !== FULL) throw e; cut = true; }
  const pics = withPictures && root !== 'workbook' ? pictures(zip, root, main, xml, only) : { list: [], more: 0, cropped: 0 }; // [fork]
  return { ext, text: out.parts.join('').trim().slice(0, MAX_TEXT), cut, pics };
}

// What "open" hands over for an Office file. f: {rel, size} from store.readFile; t: the room's texts.
// page: one slide or sheet. canSee: add the pictures, as files in a temporary folder (`dir`) that
// the caller deletes after the turn.
export function openOffice(f, abs, t, { page = 0, canSee = false } = {}) {
  if (f.size > OFFICE_MAX_BYTES) return { rel: f.rel, text: t.officeBad };
  const only = Math.max(0, Math.floor(Number(page)) || 0);
  try {
    const { ext, text, cut, pics } = officeText(fs.readFileSync(abs), { only, withPictures: canSee });
    const head = [canSee && ext !== '.xlsx' ? t.officeNote : t.officeNoteBlind, cut && t.officeLong, pics.list.length && t.officePics(pics.list.map((p) => p.slide)), pics.more && t.officeMorePics(pics.more), pics.cropped && officeCroppedPics(pics.cropped)].filter(Boolean).join(' '); // [fork]
    const opened = { rel: f.rel, text: `${head}\n${text || t.officeEmpty}` };
    if (pics.list.length) {
      opened.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'room-office-'));
      opened.images = pics.list.map((p, i) => path.join(opened.dir, `${i + 1}${p.ext}`));
      try {
        opened.images.forEach((file, i) => fs.writeFileSync(file, pics.list[i].data));
      } catch (e) {
        fs.rmSync(opened.dir, { recursive: true, force: true });
        throw e;
      }
    }
    return opened;
  } catch (e) {
    return { rel: f.rel, text: e instanceof RangeError && /^\d+$/.test(e.message) ? t.officeNoPage(only, e.message) : t.officeBad };
  }
}
