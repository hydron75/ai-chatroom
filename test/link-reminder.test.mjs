// [fork] Offline tests for "fetch" (lib/link-reader.mjs; a server on this computer only) and
// "schedule" (lib/reminders.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
const { publicAddress, sharedLink, pageText, readLink, openLink } = await import('../lib/link-reader.mjs');
const { Reminders } = await import('../lib/reminders.mjs');
const { parseAction, buildBrief } = await import('../lib/prompt.mjs');

test('only public IPv4 on 80/443', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.169.254', '100.100.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::ffff:127.0.0.1', '2001:4860:4860::8888', 'x']) assert.equal(publicAddress(ip, 443), false, ip);
  assert.equal(publicAddress('8.8.8.8', 443), true);
  assert.equal(publicAddress('8.8.8.8', 8321), false);
});

test('home and odd addresses are refused before connecting, however they are written', async () => {
  for (const u of ['http://127.0.0.1/', 'http://127.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://[::1]/', 'http://[::ffff:7f00:1]/', 'http://localhost/', 'http://user:pw@8.8.8.8/', 'file:///etc/hosts', 'https://8.8.8.8:8321/']) {
    await assert.rejects(readLink(u, { timeoutMs: 3000 }), { code: 'BLOCKED' }, u);
  }
});

test('only links the owner or the dev session posted', () => {
  const list = [{ from: 'user', text: '이거 봐 https://example.com/a?b=1를 읽어줘' }, { from: 'grok', text: 'https://evil.example/x' }, { from: 'system', text: 'https://sys.example/' }, { from: 'user' }];
  assert.equal(sharedLink(list, 'https://example.com/a?b=1'), true);
  assert.equal(sharedLink(list, 'example.com/a'), true);
  assert.equal(sharedLink(list, 'https://example.com/a?b=1&secret=x'), false);
  const other = [{ from: 'user', text: 'https://notevil.com/a 비밀번호는 1234 https://go.example/r?u=bad.com/x/y.com 와 https://example.com를' }];
  for (const u of ['https://notevil.com/a 비밀번호는 1234', 'https://notevil.com/a\n비밀', 'evil.com/a', 'bad.com/x', 'y.com', 'https://example.co']) assert.equal(sharedLink(other, u), false, u);
  const korean = [{ from: 'user', text: 'https://ko.example/wiki/설탕 그리고 https://ko.example/wiki/%EB%88%88?q=a%20b' }];
  for (const u of ['https://ko.example/wiki/%EC%84%A4%ED%83%95', 'https://ko.example/wiki/설탕'.normalize('NFD'), 'https://ko.example/wiki/눈?q=a%20b']) assert.equal(sharedLink(korean, u), true, u);
  for (const u of ['https://ko.example/wiki/%EC%84%A4%ED%83%95%20%EA%B7%B8', 'https://ko.example/wiki/%EC%84%A4%ED%83%95%C2%A0', 'https://ko.example/wiki/%EC%86%8C']) assert.equal(sharedLink(korean, u), false, u);
  for (const u of ['https://notevil.com/a', 'https://example.com/', 'example.com']) assert.equal(sharedLink(other, u), true, u);
  for (const u of ['https://evil.example/x', 'https://sys.example/', '', 'https://']) assert.equal(sharedLink(list, u), false, u);
});

test('pageText: article text, dates and entities; menus and scripts left out; broken pages end quickly', () => {
  const p = pageText(`<html><head><title>창 &amp; 문</title><meta property="article:published_time" content="2026-12-18T09:00:00+09:00"><meta content='요약' name=description>
    <script>if (a<b) document.write("<p>숨김</p>")</script></head><body><nav>메뉴</nav><article><h1>제목</h1><!-- <p>주석</p> --><p data-x='{"a":"<i>샘</i>"}'>본문 <b title="a>b">굵게</b> 3 < 5 &#44032;</p><p>${'글 '.repeat(120)}</p></article><footer>바닥</footer></body></html>`);
  assert.deepEqual([p.title, p.published, p.about], ['창 & 문', '2026-12-18T09:00:00+09:00', '요약']);
  assert.match(p.text, /^제목\n본문 굵게 3 < 5 가\n글/);
  assert.doesNotMatch(p.text, /메뉴|숨김|주석|바닥|샘|">/);
  assert.equal(pageText('<script type="application/ld+json">{"datePublished": "2026-12-01"}</script>짧음').published, '2026-12-01');
  const start = Date.now();
  for (const junk of ['<', '<a ', '<!--', '<script>', '&#', '<p title="', '<a =\'', '<article>', 'x"']) pageText(`${junk.repeat(400000)}>`);
  assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
});

test('readLink: redirects, gzip, Korean encodings, size cap, other file types, errors, slowness', async (t) => {
  const euckr = Buffer.from([0xb0, 0xa1]); // 가
  const server = http.createServer((q, s) => {
    const html = { 'content-type': 'text/html; charset=utf-8' };
    if (q.url === '/go') { s.writeHead(302, { location: '/gz' }); s.end(); }
    else if (q.url === '/gz') { s.writeHead(200, { ...html, 'content-encoding': 'gzip' }); s.end(zlib.gzipSync('<title>압축</title><p>본문</p>')); }
    else if (q.url === '/kr') { s.writeHead(200, { 'content-type': 'text/html' }); s.end(Buffer.concat([Buffer.from('<meta charset="euc-kr"><p>'), euckr])); }
    else if (q.url === '/big') { s.writeHead(200, { ...html, 'content-encoding': 'gzip' }); s.end(zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024, 'a '))); }
    else if (q.url === '/bad') { s.writeHead(200, { ...html, 'content-encoding': 'gzip' }); s.end('not gzip'); }
    else if (q.url === '/pdf') { s.writeHead(200, { 'content-type': 'application/pdf' }); s.end('%PDF'); }
    else if (q.url === '/loop') { s.writeHead(302, { location: '/loop' }); s.end(); }
    else if (q.url === '/home') { s.writeHead(302, { location: `http://127.0.0.2:${server.address().port}/gz` }); s.end(); }
    else if (q.url === '/101') q.socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
    else if (q.url === '/slow') { s.writeHead(200, html); s.write('<p>'); }
    else { s.writeHead(404); s.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const opts = { allow: (ip) => ip === '127.0.0.1' };
  const go = await readLink(`${base}/go`, opts);
  assert.deepEqual([go.title, go.text, go.url], ['압축', '압축\n본문'.split('\n').at(-1), `${base}/gz`]);
  assert.equal((await readLink(`${base}/kr`, opts)).text, '가');
  const big = await readLink(`${base}/big`, opts);
  assert.deepEqual([big.text.length, big.cut], [20000, true]);
  await assert.rejects(readLink(`${base}/home`, opts), { code: 'BLOCKED' }, 'checked again after a redirect');
  await assert.rejects(readLink(`${base}/pdf`, opts), { code: 'TYPE' });
  await assert.rejects(readLink(`${base}/loop`, opts), { code: 'STATUS' });
  await assert.rejects(readLink(`${base}/none`, opts), { code: 'STATUS', status: 404 });
  await assert.rejects(readLink(`${base}/bad`, opts));
  await assert.rejects(readLink(`${base}/101`, { ...opts, timeoutMs: 2000 }));
  const texts = { linkTitle: (u) => `L ${u}`, linkNotShared: 'NO', linkFail: (w) => `FAIL ${w}`, linkSlow: 'SLOW', linkNote: 'NOTE', linkDates: (a, b) => `D ${a || '?'}${b}`, linkThin: 'THIN' };
  const said = [{ from: 'user', text: `${base}/slow ${base}/gz` }];
  assert.equal((await openLink(`${base}/slow`, said, texts, { ...opts, timeoutMs: 300 })).text, 'FAIL SLOW');
  assert.match((await openLink(`${base}/gz`, said, texts, opts)).text, /^NOTE\n압축\n.*\nD \?\n\nTHIN\n본문$/);
  assert.equal((await openLink(`${base}/kr`, said, texts, opts)).text, 'NO');
});

test('reminders: local time, limits, order, cancel, restart, taken out once, damaged file kept', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remind-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'data'));
  const now = new Date(2026, 11, 18, 20, 0).getTime();
  const r = new Reminders(home);
  const late = r.add('gpt', { at: '2026-12-20 09:30', text: ' 회의 ' }, now);
  const soon = r.add('gemini', { at: '2026-12-19T10:00', text: '약' }, now);
  assert.deepEqual([late.text, new Date(soon.at).getHours(), r.list.map((x) => x.id)], ['회의', 10, [2, 1]]);
  for (const [bad, why] of [[{ at: '내일', text: 'x' }, 'time'], [{ at: '2026-12-19', text: 'x' }, 'time'], [{ at: '2026-12-18T19:59', text: 'x' }, 'past'], [{ at: '2028-01-01T00:00', text: 'x' }, 'far'], [{ at: '2026-12-19T10:00' }, 'text'], [undefined, 'time'], [{ at: '2027-02-30T10:00', text: 'x' }, 'time'], [{ at: '2026-12-19T10:00', text: 'x'.repeat(1001) }, 'long']]) assert.throws(() => r.add('gpt', bad, now), { message: why });
  const again = new Reminders(home);
  assert.equal(again.cancel('1').text, '회의');
  assert.equal(again.cancel(1), null);
  assert.equal(again.cancel(true), null);
  assert.equal(again.due(now).length, 0);
  assert.equal(again.due(soon.at)[0].text, '약');
  assert.equal(new Reminders(home).due(soon.at).length, 0);
  assert.equal(again.add('gpt', { at: '2026-12-19T10:00', text: 'x' }, now).id, 3);
  for (let i = again.list.length; i < 30; i++) again.add('gpt', { at: '2026-12-19T10:00', text: 'x' }, now);
  assert.throws(() => again.add('gpt', { at: '2026-12-19T10:00', text: 'x' }, now), { message: 'full' });
  const save = again.save;
  again.save = () => { throw new Error('EPERM'); };
  assert.throws(() => again.cancel(3), /EPERM/);
  assert.equal(again.list.length, 30, 'nothing changes when it cannot be saved');
  assert.equal(again.due(soon.at).length, 30, 'due ones still go out');
  again.save = save;
  fs.writeFileSync(path.join(home, 'data', 'reminders.json'), '{broken');
  assert.equal(new Reminders(home).list.length, 0);
  assert.ok(fs.readdirSync(path.join(home, 'data')).some((f) => f.startsWith('reminders.broken-')));
});

test('a reply with only fetch or schedule counts; fetch is offered only when web search is on', () => {
  for (const s of ['{"fetch":"https://a.example"}', '{"schedule":{"at":"x"}}', '{"schedule_cancel":3}']) assert.deepEqual(parseAction(s), JSON.parse(s));
  const brief = (webSearch) => buildBrief('claude', { agents: { claude: {} }, webSearch, userName: 'x', roomName: 'y' }, {});
  assert.ok(brief(true).includes('"fetch"'));
  assert.ok(!brief(false).includes('"fetch"'));
  assert.ok(brief(false).includes('"schedule"') && !brief(true).includes('undefined'));
});

test('a name that also points inside the home network is refused, before and after a redirect', async (t) => {
  const answers = { 'ok.example': ['93.184.216.34'], 'mixed.example': ['192.168.0.1', '93.184.216.34'] };
  t.mock.method(dns, 'lookup', (name, opts, cb) => cb(null, answers[name].map((address) => ({ address, family: 4 }))));
  const reached = [];
  let all;
  t.mock.method(https, 'get', (url, opts, respond) => {
    const req = new EventEmitter();
    opts.lookup(url.hostname, { all }, (e, address) => setImmediate(() => {
      if (e) { req.emit('error', e); return; }
      reached.push([url.hostname, all ? address[0].address : address]);
      const res = Readable.from([Buffer.from('private')]);
      res.statusCode = url.hostname === 'ok.example' ? 302 : 200;
      res.headers = { location: 'https://mixed.example/', 'content-type': 'text/plain' };
      respond(res);
    }));
    return req;
  });
  for (all of [true, false]) {
    reached.length = 0;
    await assert.rejects(readLink('https://mixed.example/'), { code: 'BLOCKED' });
    await assert.rejects(readLink('https://ok.example/'), { code: 'BLOCKED' });
    assert.deepEqual(reached, [['ok.example', '93.184.216.34']]);
  }
});

test('reminders: one checked a little late still goes out once, and later ones wait', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remind-late-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'data'));
  const now = new Date(2026, 11, 18, 20, 0).getTime();
  const r = new Reminders(home);
  const first = r.add('gpt', { at: '2026-12-19T10:00', text: 'first' }, now);
  r.add('gpt', { at: '2026-12-19T11:00', text: 'second' }, now);
  assert.deepEqual(new Reminders(home).due(first.at + 123456).map((x) => x.text), ['first']);
  const again = new Reminders(home);
  assert.deepEqual([again.due(first.at + 123456), again.list.map((x) => x.text)], [[], ['second']]);
});
