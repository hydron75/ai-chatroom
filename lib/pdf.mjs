// [fork] Page count of a PDF, so a huge one is refused before it is paid for. No PDF library:
// the file itself goes to the member's API, which reads it natively.
import fs from 'node:fs';
import zlib from 'node:zlib';

export const PDF_MAX_BYTES = 10 * 1024 * 1024;
export const PDF_MAX_PAGES = 50;

const countPages = (s) => (s.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;

// 0 = not a PDF, password-protected, or the pages could not be counted.
export function pdfPages(buf) {
  const raw = buf.toString('latin1');
  if (!raw.slice(0, 1024).includes('%PDF-') || /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(raw)) return 0;
  let n = countPages(raw);
  // PDF 1.5+ may keep the page objects inside compressed object streams.
  for (const m of raw.matchAll(/\/Type\s*\/ObjStm[\s\S]{0,400}?stream\r?\n/g)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    try { n += countPages(zlib.inflateSync(buf.subarray(start, end), { maxOutputLength: 20 * 1024 * 1024 }).toString('latin1')); } catch { /* other filter */ }
  }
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
