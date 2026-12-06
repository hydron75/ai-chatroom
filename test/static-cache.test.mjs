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
