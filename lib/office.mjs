// [fork] Text of a .docx / .xlsx / .pptx, so every member reads the same thing. Sent as files,
// Claude refuses all three and others dropped Word tables or slide notes (live check 2026-12-18).
// Text only: pictures and charts are not read. No library: the files are zips of XML.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const OFFICE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_UNZIPPED = 30 * 1024 * 1024; // a small zip can unpack to gigabytes

// {name -> text()} of the zip, or a throw for anything that is not a plain zip.
function unzip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && end > buf.length - 65558 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || buf.readUInt32LE(end) !== 0x06054b50) throw new Error('not a zip');
  const files = new Map();
  let budget = MAX_UNZIPPED;
  let p = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const [method, size, nameLen] = [buf.readUInt16LE(p + 10), buf.readUInt32LE(p + 20), buf.readUInt16LE(p + 28)];
    const local = buf.readUInt32LE(p + 42);
    files.set(buf.toString('utf8', p + 46, p + 46 + nameLen), () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error('unknown zip method');
      const out = method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, budget) }) : raw;
      budget -= out.length;
      if (budget < 0) throw new Error('unpacks too big');
      return out.toString('utf8');
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

const MAIN = { '.docx': 'word/document.xml', '.xlsx': 'xl/workbook.xml', '.pptx': 'ppt/presentation.xml' };

const unescape = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (m, hex, dec, name) => {
  if (name) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name.toLowerCase()];
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
const attr = (attrs, name) => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? unescape(m[1]) : '';
};
// Walks the XML once: open(tag, attrs) / close(tag) / text(string). <a/> is an open and a close.
function walk(xml, { open = () => {}, close = () => {}, text = () => {} }) {
  for (const m of xml.matchAll(/<(\/?)([A-Za-z][\w:.-]*)([^<>]*)>|([^<>]+)/g)) {
    if (m[4] !== undefined) { text(unescape(m[4])); continue; }
    const tag = m[2].replace(/^x:/, ''); // some programs write <x:c> for <c>
    if (m[1]) close(tag);
    else { open(tag, m[3]); if (m[3].endsWith('/')) close(tag); }
  }
}

// Paragraphs of Word (w:) or PowerPoint (a:) XML; a table row becomes "cell | cell".
function paragraphs(xml) {
  let out = '', on = false, skip = 0, cells = 0;
  walk(xml, {
    open(tag) {
      const t = tag.replace(/^[wa]:/, '');
      // mc:Fallback repeats its sibling for old apps; a:fld is the slide number.
      if (tag === 'mc:Fallback' || tag === 'a:fld') skip++;
      else if (t === 't') on = true;
      else if (t === 'tc') cells++;
      else if (tag === 'w:tab') out += '\t';
      else if (t === 'br') out += cells ? ' ' : '\n';
    },
    close(tag) {
      const t = tag.replace(/^[wa]:/, '');
      if (tag === 'mc:Fallback' || tag === 'a:fld') skip--;
      else if (t === 't') on = false;
      else if (t === 'tc') { cells--; out = `${out.trimEnd()} | `; }
      else if (t === 'tr') out = `${out.replace(/ \| $/, '')}${cells ? ' ' : '\n'}`;
      else if (tag === 'w:p' || tag === 'a:p') out += cells ? ' ' : '\n';
    },
    text(s) { if (on && !skip) out += s; },
  });
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// relationship id -> path inside the zip
function rels(zip, part) {
  const dir = path.posix.dirname(part);
  const out = new Map();
  const f = zip.get(`${dir}/_rels/${path.posix.basename(part)}.rels`);
  if (f) walk(f(), { open(tag, a) {
    if (tag !== 'Relationship') return;
    const target = attr(a, 'Target');
    out.set(attr(a, 'Id'), target.startsWith('/') ? target.slice(1) : path.posix.join(dir, target));
  } });
  return out;
}

function docx(zip) {
  const parts = [paragraphs(zip.get(MAIN['.docx'])())];
  for (const name of ['footnotes', 'endnotes', 'comments']) {
    const text = zip.has(`word/${name}.xml`) ? paragraphs(zip.get(`word/${name}.xml`)()) : '';
    if (text) parts.push(`[${name}]\n${text}`);
  }
  return parts.join('\n\n');
}

function pptx(zip) {
  const main = MAIN['.pptx'];
  const at = rels(zip, main);
  const slides = [];
  walk(zip.get(main)(), { open(tag, a) { if (tag === 'p:sldId') slides.push(at.get(attr(a, 'r:id'))); } });
  return slides.filter((s) => zip.has(s)).map((s, i) => {
    const notes = [...rels(zip, s).values()].find((r) => r.includes('/notesSlides/') && zip.has(r));
    const note = notes ? paragraphs(zip.get(notes)()) : '';
    return `[slide ${i + 1}]\n${paragraphs(zip.get(s)())}${note ? `\n[slide ${i + 1} notes]\n${note}` : ''}`;
  }).join('\n\n');
}

// Cell style number -> true when it shows a date or time.
function dateStyles(zip) {
  const custom = new Map();
  const styles = [];
  let inXfs = false;
  if (zip.has('xl/styles.xml')) walk(zip.get('xl/styles.xml')(), {
    open(tag, a) {
      if (tag === 'numFmt') custom.set(attr(a, 'numFmtId'), /[ymdhs]/i.test(attr(a, 'formatCode').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')));
      else if (tag === 'cellXfs') inXfs = true;
      else if (tag === 'xf' && inXfs) {
        const id = attr(a, 'numFmtId');
        styles.push(custom.get(id) ?? ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)));
      }
    },
    close(tag) { if (tag === 'cellXfs') inXfs = false; },
  });
  return styles;
}
function excelDate(v, from1904) {
  const n = Number(v);
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round((n + (from1904 ? 1462 : 0)) * 86400) * 1000);
  if (v === '' || Number.isNaN(d.getTime())) return v;
  const iso = d.toISOString();
  return n < 1 ? iso.slice(11, 19) : n % 1 ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function xlsx(zip) {
  const main = MAIN['.xlsx'];
  const at = rels(zip, main);
  const sheets = [];
  let from1904 = false;
  walk(zip.get(main)(), { open(tag, a) {
    if (tag === 'sheet') sheets.push({ name: attr(a, 'name'), part: at.get(attr(a, 'r:id')) });
    else if (tag === 'workbookPr') from1904 = /^(1|true)$/.test(attr(a, 'date1904'));
  } });
  // Shared strings: one per <si>, without the reading aid (<rPh>) of Japanese text.
  const strings = [];
  let on = false, ph = false;
  if (zip.has('xl/sharedStrings.xml')) walk(zip.get('xl/sharedStrings.xml')(), {
    open(tag) { if (tag === 'si') strings.push(''); else if (tag === 'rPh') ph = true; else if (tag === 't') on = !ph; },
    close(tag) { if (tag === 'rPh') ph = false; else if (tag === 't') on = false; },
    text(s) { if (on) strings[strings.length - 1] += s; },
  });
  const dates = dateStyles(zip);
  return sheets.filter((s) => zip.has(s.part)).map((s) => {
    const rows = [];
    let row = [], c = null, field = '';
    walk(zip.get(s.part)(), {
      open(tag, a) {
        if (tag === 'row') row = [];
        else if (tag === 'c') c = { ref: attr(a, 'r'), type: attr(a, 't'), style: attr(a, 's'), v: '', f: '' };
        else if (tag === 'v' || tag === 't') field = 'v';
        else if (tag === 'f') field = 'f';
      },
      close(tag) {
        if (tag === 'v' || tag === 't' || tag === 'f') field = '';
        else if (tag === 'c' && c) {
          const v = c.type === 's' ? strings[c.v] ?? '' : c.type === 'b' ? (c.v === '1' ? 'TRUE' : 'FALSE')
            : (!c.type || c.type === 'n') && dates[c.style] ? excelDate(c.v, from1904) : c.v;
          if (v !== '' || c.f) row.push(`${c.ref}: ${v.replace(/\s*\n\s*/g, ' ')}${c.f ? ` (=${c.f})` : ''}`);
          c = null;
        } else if (tag === 'row' && row.length) rows.push(row.join(' | '));
      },
      text(x) { if (c && field) c[field] += x; },
    });
    return `[sheet: ${s.name}]\n${rows.join('\n')}`;
  }).join('\n\n');
}

// {ext, text} by what is inside the file, not by its name. Throws for a password-protected
// file (not a zip then), an old .doc/.xls/.ppt, a broken file, or one that unpacks too big.
export function officeText(buf) {
  const zip = unzip(buf);
  const ext = Object.keys(MAIN).find((e) => zip.has(MAIN[e]));
  if (!ext) throw new Error('not an Office file');
  return { ext, text: { '.docx': docx, '.xlsx': xlsx, '.pptx': pptx }[ext](zip) };
}

// What "open" hands over for an Office file. f: {rel, size} from store.readFile; t: the room's texts.
export function openOffice(f, abs, t) {
  if (f.size > OFFICE_MAX_BYTES) return { rel: f.rel, text: t.officeBad };
  try {
    return { rel: f.rel, text: `${t.officeNote}\n${officeText(fs.readFileSync(abs)).text || t.officeEmpty}` };
  } catch {
    return { rel: f.rel, text: t.officeBad };
  }
}
