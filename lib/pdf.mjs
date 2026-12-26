// [fork] Page count of a PDF, so a huge one is refused before it is paid for. No PDF library:
// the file itself goes to the member's API, which reads it natively.
import fs from 'node:fs';
import zlib from 'node:zlib';

export const PDF_MAX_BYTES = 10 * 1024 * 1024;
export const PDF_MAX_PAGES = 50;

// [fork] K048: a complete page tree excludes pages removed by incremental saves.
function treePages(objects, root) {
  const catalog = objects.get(root);
  if (catalog?.type !== 'Catalog') return null;
  const pages = /\/Pages\s+(\d+)\s+\d+\s+R\b/.exec(catalog.body);
  if (!pages) return null;
  const stack = [Number(pages[1])];
  const seen = new Set();
  let count = 0;
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) return null;
    seen.add(id);
    const node = objects.get(id);
    if (node?.type === 'Page') { count++; continue; }
    if (node?.type !== 'Pages') return null;
    let kids = /\/Kids\s*\[([^\[\]]*)\]/.exec(node.body)?.[1];
    const indirect = /\/Kids\s+(\d+)\s+\d+\s+R\b/.exec(node.body);
    if (indirect) {
      const key = Number(indirect[1]);
      const array = objects.get(key);
      if (seen.has(key) || array?.type !== 'Array') return null;
      seen.add(key);
      kids = /^\s*\[([^\[\]]*)\]/.exec(array.body)?.[1];
    }
    if (kids == null) return null;
    kids = kids.trim();
    const ref = /\s*(\d+)\s+\d+\s+R\b/y;
    while (ref.lastIndex < kids.length) {
      const m = ref.exec(kids);
      if (!m) return null;
      stack.push(Number(m[1]));
    }
  }
  return count;
}

// [fork] K048: /N pairs of object number and offset relative to /First.
function unpackObjects(dict, data, put) {
  const n = Number(/\/N\s+(\d+)/.exec(dict)?.[1]);
  const first = Number(/\/First\s+(\d+)/.exec(dict)?.[1]);
  if (!(n > 0 && first > 0 && first < data.length)) return false;
  const pair = /\s*(\d+)\s+(\d+)/y;
  let id, start;
  for (let i = 0; i < n; i++) {
    const m = pair.exec(data);
    if (!m || pair.lastIndex > first) return false;
    const next = first + Number(m[2]);
    if (next >= data.length || (i && next <= start)) return false;
    if (i) put(id, data.slice(start, next));
    id = Number(m[1]);
    start = next;
  }
  put(id, data.slice(start));
  return true;
}

// [fork] Comments can hide object headers as well as end markers.
function skipComment(src, i) {
  while (i < src.length && src[i] !== '\r' && src[i] !== '\n') i++;
  return i;
}

// [fork] Only recognize markers outside literal strings, comments and PDF names.
const delimiter = (c) => !c || /[\0\s()<>\[\]\/%]/.test(c);
function scanBody(src, start, kind) {
  const parts = [];
  let i = start, from = start, marker = '';
  while (i < src.length) {
    const c = src[i];
    if (c === '(' || c === '%') {
      if (i > from) parts.push(src.slice(from, i));
      i++;
      if (c === '(') {
        let depth = 1;
        while (depth && i < src.length) {
          const ch = src[i++];
          if (ch === '\\') i++;
          else if (ch === '(') depth++;
          else if (ch === ')') depth--;
        }
        if (depth) return null;
        parts.push('()');
      } else {
        i = skipComment(src, i);
        parts.push(' ');
      }
      from = i;
      continue;
    }
    if (kind === 'trailer' && src.startsWith('>>', i)) { marker = '>>'; break; }
    if (kind === 'object' && (c === 'e' || c === 's') && src[i - 1] !== '/' && delimiter(src[i - 1])) {
      if (src.startsWith('endobj', i) && delimiter(src[i + 6])) { marker = 'endobj'; break; }
      const stream = src.startsWith('stream', i) && /^stream[ \t]*(?:\r\n|\n|\r)/.exec(src.slice(i, i + 20)); // some writers add a space or a bare CR
      if (stream) { marker = stream[0]; break; }
    }
    i++;
  }
  if (!marker && kind === 'object') return null;
  parts.push(src.slice(from, i));
  return { body: parts.join(''), marker, next: i + marker.length };
}

// [fork] The dictionary at i, without its strings, comments and nested dictionaries. null = not a complete one.
function dictAt(src, i) {
  let dict = '', depth = 0, string = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (string) {
      if (c === '\\') i++;
      else if (c === '(') string++;
      else if (c === ')') string--;
    } else if (c === '(') string = 1;
    else if (c === '%') { i = skipComment(src, i); dict += ' '; }
    else if (src.startsWith('<<', i)) { depth++; i++; dict += ' '; }
    else if (src.startsWith('>>', i)) {
      i++;
      dict += ' ';
      if (--depth <= 0) return depth ? null : { dict, end: i };
    } else if (!depth && !/[\0\s]/.test(c)) return null;
    else if (c === '<') { i = src.indexOf('>', i); if (i < 0) return null; }
    else if (depth === 1) dict += c;
  }
  return null;
}

// [fork] Text can quote "/Encrypt 1 0 R", so look only where a reader does: follow startxref through every
// trailer and cross-reference stream. A file with that name in it and a chain that can't be followed is refused.
const ENCRYPT = /\/(?:E|#45)(?:n|#6[eE])(?:c|#63)(?:r|#72)(?:y|#79)(?:p|#70)(?:t|#74)(?![^\0\s()<>\[\]\/%])/;
function encrypted(raw) {
  if (!ENCRYPT.test(raw)) return false;
  const last = /^startxref[\0\s]+(\d+)/.exec(raw.slice(raw.lastIndexOf('startxref')).slice(0, 100));
  if (!last) return true;
  const base = raw.indexOf('%PDF-'); // offsets count from here when something precedes the header
  const todo = [Number(last[1])];
  const seen = new Set();
  let budget = raw.length; // sections don't overlap, so a crafted chain can't rescan the file
  while (todo.length) {
    const pos = todo.pop();
    if (seen.has(pos)) continue;
    seen.add(pos);
    const section = /[\0\s]*(?:xref[\0\s\dnf]+trailer|\d+[\0\s]+\d+[\0\s]+obj)/y;
    section.lastIndex = pos;
    if (!section.test(raw)) {
      section.lastIndex = pos + base;
      if (!base || !section.test(raw)) return true;
    }
    const found = dictAt(raw, section.lastIndex);
    if (!found) return true;
    budget -= found.end - pos;
    if (budget < 0) return true;
    const dict = found.dict.replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (ENCRYPT.test(dict)) return true;
    for (const [, at] of dict.matchAll(/\/(?:Prev|XRefStm)(?![^\0\s()<>\[\]\/%])[\0\s]*(\d+)?/g)) {
      if (!at) return true;
      todo.push(Number(at));
    }
  }
  return false;
}

// 0 = not a PDF, password-protected, or the pages could not be counted.
export function pdfPages(buf) {
  if (buf.length > PDF_MAX_BYTES) return 0; // [fork] K048
  const raw = buf.toString('latin1');
  if (!raw.slice(0, 1024).includes('%PDF-') || encrypted(raw)) return 0; // [fork]
  // [fork] K048: scan forward once, replacing even a Page redefined as a different object.
  const objects = new Map();
  let catalog, root, unknown = false;
  // [fork] Use the same cleaned body for type detection and tree traversal.
  function put(id, body) {
    const type = /^\s*\[/.test(body) ? 'Array' : /\/Type\s*\/(Pages?|Catalog|ObjStm|XRef)\b/.exec(body)?.[1];
    if (type === 'Catalog') catalog = id;
    if (type === 'Catalog' || type === 'Pages' || type === 'Page' || type === 'Array') objects.set(id, { type, body });
    else objects.delete(id);
    return type;
  }
  let budget = 60 * 1024 * 1024; // bytes read and unpacked below, so a crafted file can't stall the room
  // [fork] A commented header must not start a scan into the next object.
  const head = /%|\b(?:(\d+)\s+\d+\s+obj|trailer)\b/g;
  let m;
  while ((m = head.exec(raw))) {
    if (m[0] === '%') { head.lastIndex = skipComment(raw, head.lastIndex); continue; }
    // [fork] Never resume inside an unterminated string or count a partial file.
    const scanned = scanBody(raw, head.lastIndex, m[1] ? 'object' : 'trailer');
    if (!scanned) return 0;
    const { body: dict, marker, next } = scanned;
    if (!marker) break;
    head.lastIndex = next;
    const type = m[1] && put(Number(m[1]), dict);
    if (!m[1] || type === 'XRef') {
      const ref = /\/Root\s+(\d+)\s+\d+\s+R\b/.exec(dict);
      if (ref) root = Number(ref[1]);
    }
    if (!marker.startsWith('stream')) continue;
    const start = head.lastIndex;
    const end = raw.indexOf('endstream', start);
    // [fork] Without a stream boundary even a complete earlier tree may be stale.
    if (end < 0) return 0;
    head.lastIndex = end + 9;
    if (type !== 'ObjStm') continue;
    budget -= end - start;
    if (budget <= 0) return 0;
    let data = raw.slice(start, end);
    if (/\/Filter\b/.test(dict)) {
      if (!/\/Filter\s*(?:\/(?:FlateDecode|Fl)\b|\[\s*\/(?:FlateDecode|Fl)\s*\])/.test(dict)) { unknown = true; continue; }
      // [fork] K048: even a tiny or corrupt stream allocates one zlib output chunk.
      const maxOutputLength = Math.min(budget, 20 * 1024 * 1024);
      budget -= zlib.constants.Z_DEFAULT_CHUNK;
      if (budget <= 0) return 0;
      try {
        const out = zlib.inflateSync(buf.subarray(start, end), { maxOutputLength });
        budget -= Math.max(0, out.length - zlib.constants.Z_DEFAULT_CHUNK);
        if (budget <= 0) return 0;
        data = out.toString('latin1');
      } catch (e) {
        if (e.code === 'ERR_BUFFER_TOO_LARGE') return 0;
        unknown = true;
        continue;
      }
    }
    // [fork] A packed member must close its strings within its own offsets.
    let malformed = false;
    if (!unpackObjects(dict, data, (id, src) => {
      const member = scanBody(src, 0, 'member');
      if (!member) malformed = true;
      else put(id, member.body);
    })) unknown = true;
    if (malformed) return 0;
  }
  const pages = treePages(objects, root ?? catalog);
  if (pages != null) return pages;
  if (unknown) return 0;
  let n = 0;
  for (const obj of objects.values()) if (obj.type === 'Page') n++;
  return n;
}

// What "open" hands over for a PDF: the file itself, or the reason it can't be opened.
// f: {rel, size} from store.readFile; t: the room's texts (server.mjs).
export function openPdf(f, abs, canRead, t) {
  const say = (text) => ({ rel: f.rel, text });
  if (!canRead) return say(t.pdfCli);
  if (f.size > PDF_MAX_BYTES) return say(t.pdfTooBig((f.size / 1048576).toFixed(1), PDF_MAX_BYTES / 1048576));
  const pages = pdfPages(fs.readFileSync(abs));
  if (!pages) return say(t.pdfBad);
  if (pages > PDF_MAX_PAGES) return say(t.pdfTooLong(pages, PDF_MAX_PAGES));
  return { rel: f.rel, pdf: abs };
}
