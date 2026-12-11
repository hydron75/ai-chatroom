// [fork] Static file ETag/304 + gzip (lib/static-cache.mjs). Local loopback server only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { weakEtag, isNotModified, acceptsGzip, shouldGzip, sendValidated } from '../lib/static-cache.mjs';

test('validator helpers', () => {
  const etag = weakEtag({ size: 300, mtimeMs: 1700000000123.7 });
  assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.notEqual(weakEtag({ size: 300, mtimeMs: 1 }, 'ko'), weakEtag({ size: 300, mtimeMs: 1 }, 'en'));
  assert.equal(isNotModified(etag, etag), true);
  assert.equal(isNotModified(`"x", ${etag.slice(2)}`, etag), true); // weak comparison
  assert.equal(isNotModified('*', etag), true);
  assert.equal(isNotModified('"other"', etag), false);
  assert.equal(isNotModified(undefined, etag), false);
  assert.equal(acceptsGzip('gzip, deflate, br'), true);
  assert.equal(acceptsGzip('br;q=1, gzip;q=0'), false);
  assert.equal(acceptsGzip('identity'), false);
  assert.equal(shouldGzip('gzip', 'text/javascript; charset=utf-8', 5000), true);
  assert.equal(shouldGzip('gzip', 'image/png', 5000), false);
  assert.equal(shouldGzip('gzip', 'text/css', 100), false);
  assert.equal(shouldGzip('gzip', 'text/plain', 3 * 1024 * 1024), false);
});

function request(port, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('serves gzip, then 304 on revalidation, identity when gzip is not accepted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-cache-'));
  const file = path.join(dir, 'app.js');
  const text = 'console.log("room");\n'.repeat(200);
  fs.writeFileSync(file, text);
  const server = http.createServer((req, res) => {
    const st = fs.statSync(file);
    sendValidated(req, res, { etag: weakEtag(st), type: 'text/javascript; charset=utf-8', headers: { 'X-Test': '1' },
      body: fs.readFileSync(file), cacheKey: file });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const first = await request(port, { 'Accept-Encoding': 'gzip' });
    assert.equal(first.status, 200);
    assert.equal(first.headers['content-encoding'], 'gzip');
    assert.equal(first.headers.vary, 'Accept-Encoding');
    assert.equal(first.headers['cache-control'], 'no-cache');
    assert.equal(Number(first.headers['content-length']), first.body.length);
    assert.ok(first.body.length < text.length / 4);
    assert.equal(zlib.gunzipSync(first.body).toString(), text);

    const again = await request(port, { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    assert.equal(again.headers.etag, first.headers.etag);
    assert.equal(again.headers['x-test'], '1');

    const plain = await request(port, {});
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.body.toString(), text);

    fs.writeFileSync(file, `${text}// changed\n`);
    const changed = await request(port, { 'If-None-Match': first.headers.etag });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, first.headers.etag);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fn(server.address().port); } finally { server.close(); }
}

test('html language salt: switching the room language changes the ETag and resends the page', async () => {
  const st = { size: 4000, mtimeMs: 1700000000000 };
  let lang = 'ko';
  const html = () => Buffer.from(`<html lang="${lang}">${'x'.repeat(4000)}</html>`);
  await withServer((req, res) => sendValidated(req, res, {
    etag: weakEtag(st, lang), type: 'text/html; charset=utf-8', body: html(), cacheKey: 'lang-salt.html',
  }), async (port) => {
    const ko = await request(port, {});
    assert.equal(ko.status, 200);
    assert.equal((await request(port, { 'If-None-Match': ko.headers.etag })).status, 304);
    lang = 'en';
    const en = await request(port, { 'If-None-Match': ko.headers.etag });
    assert.equal(en.status, 200);
    assert.notEqual(en.headers.etag, ko.headers.etag);
    assert.match(en.body.toString(), /<html lang="en">/);
  });
});

test('304 keeps Vary and Cache-Control so caches revalidate per encoding', async () => {
  const etag = weakEtag({ size: 10, mtimeMs: 1 });
  await withServer((req, res) => sendValidated(req, res, {
    etag, type: 'text/css', body: Buffer.from('a{}'.repeat(600)), cacheKey: '304-headers.css',
  }), async (port) => {
    const r = await request(port, { 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
    assert.equal(r.status, 304);
    assert.equal(r.headers.vary, 'Accept-Encoding');
    assert.equal(r.headers['cache-control'], 'no-cache');
    assert.equal(r.headers['content-encoding'], undefined);
  });
});

test('Accept-Encoding: gzip;q=0 gets identity', async () => {
  const text = 'body{}\n'.repeat(400);
  await withServer((req, res) => sendValidated(req, res, {
    etag: weakEtag({ size: text.length, mtimeMs: 2 }), type: 'text/css', body: Buffer.from(text), cacheKey: 'q0.css',
  }), async (port) => {
    const r = await request(port, { 'Accept-Encoding': 'gzip;q=0' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.toString(), text);
  });
});

test('text over 2MB is sent uncompressed even when gzip is accepted', async () => {
  const big = Buffer.alloc(2 * 1024 * 1024 + 1, 'a');
  await withServer((req, res) => sendValidated(req, res, {
    etag: weakEtag({ size: big.length, mtimeMs: 3 }), type: 'text/plain', body: big, cacheKey: 'big.txt',
  }), async (port) => {
    const r = await request(port, { 'Accept-Encoding': 'gzip' });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(Number(r.headers['content-length']), big.length);
    assert.equal(r.body.length, big.length);
  });
});

test('non-compressible type is streamed from the body function with the given size', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-cache-'));
  const file = path.join(dir, 'pic.png');
  const bytes = Buffer.alloc(5000, 7);
  fs.writeFileSync(file, bytes);
  let opened = 0;
  try {
    await withServer((req, res) => {
      const st = fs.statSync(file);
      sendValidated(req, res, { etag: weakEtag(st), type: 'image/png', size: st.size, cacheKey: file,
        body: () => { opened++; return fs.createReadStream(file); } });
    }, async (port) => {
      const r = await request(port, { 'Accept-Encoding': 'gzip' });
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-encoding'], undefined);
      assert.equal(Number(r.headers['content-length']), bytes.length);
      assert.deepEqual(r.body, bytes);
      assert.equal(opened, 1);
      const again = await request(port, { 'If-None-Match': r.headers.etag });
      assert.equal(again.status, 304);
      assert.equal(opened, 1, '304 must not open the file');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gzip cache keeps at most 64 entries and evicts the oldest first', (t) => {
  const gzip = t.mock.method(zlib, 'gzipSync');
  const body = Buffer.from('cache me\n'.repeat(200));
  const send = (i) => {
    const res = { writeHead() {}, end() {} };
    sendValidated({ headers: { 'accept-encoding': 'gzip' } }, res,
      { etag: 'W/"evict"', type: 'text/plain', body, cacheKey: `evict-${i}` });
  };
  for (let i = 0; i <= 64; i++) send(i); // 65 distinct entries
  assert.equal(gzip.mock.callCount(), 65);
  send(64); // newest is still cached
  assert.equal(gzip.mock.callCount(), 65);
  send(0); // oldest was evicted when the 65th went in
  assert.equal(gzip.mock.callCount(), 66);
});
