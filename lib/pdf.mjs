// [fork] Page count of a PDF, so a huge one is refused before it is paid for. No PDF library:
// the file itself goes to the member's API, which reads it natively.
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
