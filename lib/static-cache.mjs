// [fork] Static file revalidation (ETag / If-None-Match → 304) and gzip for text
// files (2026-12-06). Node built-ins only. Matters mostly for external access,
// where every reload used to resend all of public/.
import zlib from 'node:zlib';
import { pipeline } from 'node:stream'; // [fork] K005

const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml)|image\/svg\+xml)/;
const MIN_GZIP_BYTES = 1024;
const MAX_GZIP_BYTES = 2 * 1024 * 1024; // larger files stream uncompressed, never buffered
const GZIP_CACHE_MAX = 64;
const gzipCache = new Map(); // `${key}\n${etag}` → gzipped Buffer

// Weak validator from size + mtime; `salt` covers bodies rewritten per request (html lang).
export function weakEtag(st, salt = '') {
  const tag = `${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}${salt ? `-${salt}` : ''}`;
  return `W/"${tag}"`;
}

// RFC 9110 weak comparison against an If-None-Match list.
export function isNotModified(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch.trim()) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const opaque = (t) => t.trim().replace(/^W\//, '');
  return ifNoneMatch.split(',').some((t) => opaque(t) === opaque(etag));
}

export function acceptsGzip(acceptEncoding) {
  if (typeof acceptEncoding !== 'string') return false;
  return acceptEncoding.split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name.trim() !== 'gzip') return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

export function shouldGzip(acceptEncoding, type, size) {
  return size >= MIN_GZIP_BYTES && size <= MAX_GZIP_BYTES && COMPRESSIBLE.test(type || '') && acceptsGzip(acceptEncoding);
}

function gzipCached(key, etag, body) {
  const k = `${key}\n${etag}`;
  let gz = gzipCache.get(k);
  if (!gz) {
    gz = zlib.gzipSync(body);
    gzipCache.set(k, gz);
    if (gzipCache.size > GZIP_CACHE_MAX) gzipCache.delete(gzipCache.keys().next().value);
  }
  return gz;
}

// Answers 304 when the validator matches; otherwise sends the body, gzipped when the
// client accepts it and the type is text. `body` is a Buffer, or a function that
// streams the file (used for non-compressible files so large ones are not buffered).
export function sendValidated(req, res, { etag, type, headers = {}, size, body, cacheKey }) {
  const base = { 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding', ...headers };
  if (isNotModified(req.headers['if-none-match'], etag)) {
    res.writeHead(304, base);
    res.end();
    return;
  }
  if (Buffer.isBuffer(body) && shouldGzip(req.headers['accept-encoding'], type, body.length)) {
    const gz = gzipCached(cacheKey, etag, body);
    res.writeHead(200, { ...base, 'Content-Type': type, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
    return;
  }
  // [fork] K005: wait for data or EOF so pipeline can't destroy res before a 500.
  if (Buffer.isBuffer(body)) {
    res.writeHead(200, { ...base, 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
    return;
  }
  if (res.destroyed) return;
  const file = body();
  res.once('close', () => file.destroy());
  file.once('error', () => {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(500, headers);
    res.end();
  });
  file.once('readable', () => {
    if (res.destroyed) return;
    res.writeHead(200, { ...base, 'Content-Type': type, 'Content-Length': size });
    pipeline(file, res, () => {});
  });
}
