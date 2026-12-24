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

// 0 = not a PDF, password-protected, or the pages could not be counted.
export function pdfPages(buf) {
  if (buf.length > PDF_MAX_BYTES) return 0; // [fork] K048
  const raw = buf.toString('latin1');
  if (!raw.slice(0, 1024).includes('%PDF-') || /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(raw)) return 0;
  // [fork] K048: scan forward once, replacing even a Page redefined as a different object.
  const objects = new Map();
  let catalog, root, unknown = false;
  function put(id, src) {
    // Names inside strings and comments are not keys.
    const body = src.replace(/\((?:\\[^]|[^\\()])*\)|%[^\r\n]*/g, (s) => (s[0] === '(' ? '()' : ' '));
    const type = /^\s*\[/.test(body) ? 'Array' : /\/Type\s*\/(Pages?|Catalog|ObjStm|XRef)\b/.exec(body)?.[1];
    if (type === 'Catalog') catalog = id;
    if (type === 'Catalog' || type === 'Pages' || type === 'Page' || type === 'Array') objects.set(id, { type, body });
    else objects.delete(id);
    return type;
  }
  let budget = 60 * 1024 * 1024; // bytes read and unpacked below, so a crafted file can't stall the room
  const head = /\b(?:(\d+)\s+\d+\s+obj|trailer)\b/g;
  const objectEnd = /\bendobj\b|\bstream\r?\n/g, trailerEnd = />>/g;
  let m;
  while ((m = head.exec(raw))) {
    const stop = m[1] ? objectEnd : trailerEnd;
    stop.lastIndex = head.lastIndex;
    const marker = stop.exec(raw);
    if (!marker) break;
    const dict = raw.slice(head.lastIndex, marker.index);
    head.lastIndex = stop.lastIndex;
    const type = m[1] && put(Number(m[1]), dict);
    if (!m[1] || type === 'XRef') {
      const ref = /\/Root\s+(\d+)\s+\d+\s+R\b/.exec(dict);
      if (ref) root = Number(ref[1]);
    }
    if (!marker[0].startsWith('stream')) continue;
    const start = head.lastIndex;
    const end = raw.indexOf('endstream', start);
    if (end < 0) { unknown = true; break; }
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
    if (!unpackObjects(dict, data, put)) unknown = true;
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
