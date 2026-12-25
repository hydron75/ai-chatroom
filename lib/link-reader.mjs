// [fork] "fetch": read the page behind a link the owner put in the chat.
// Two rules keep this from becoming a way in or out of the house:
//  - only links the owner (or the dev session) posted. A page that tricks a member can't make it
//    call a made-up address with room contents in it.
//  - only public IPv4 addresses on the usual web ports, checked on the address really connected to
//    and again after every redirect, so nothing on this computer or the home network is reachable.
//    IPv6 is left out because devices at home have public-looking addresses there.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream';
import { domainToUnicode } from 'node:url';

const MAX_BYTES = 3 * 1024 * 1024; // unpacked
const MAX_TEXT = 20000;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15000;

const closed = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) closed.addSubnet(ip, bits);
export const publicAddress = (ip, port) => net.isIPv4(ip) && !closed.check(ip) && (port === 80 || port === 443);

// "%EC%84%A4" and "설" are the same address: members and browsers write either one. Only non-ASCII
// letters are turned back, so nothing like a space or a slash can appear.
const plain = (s) => s.replace(/(?:%[89a-f][\da-f])+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } }).normalize('NFC');

// Did the owner or the dev session write this link in the chat? It has to stand there as a link:
// no spaces (the words after it are not part of it), and the whole host name, not the tail of
// another one ("evil.com" in "notevil.com") or the start ("example.co" in "example.com").
export function sharedLink(messages, url) {
  const bare = plain(String(url)).replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (bare.length < 4 || /\s/.test(bare)) return false;
  const hostOnly = !/[/?#]/.test(bare);
  return messages.some((m) => {
    if ((m.from !== 'user' && m.from !== 'dev') || !m.text) return false;
    const text = plain(m.text);
    for (let i = text.indexOf(bare); i >= 0; i = text.indexOf(bare, i + 1)) {
      const before = text.slice(Math.max(0, i - 3), i), after = text.slice(i + bare.length, i + bare.length + 2);
      if (/(?:^|:\/\/|[^\w.@/:%=?&#~+-])$/.test(before) && !(hostOnly && /^(?:[\w-]|\.\w)/.test(after))) return true;
    }
    return false;
  });
}

function get(url, allow, signal) {
  return new Promise((resolve, reject) => {
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const refuse = () => Object.assign(new Error('address not allowed'), { code: 'BLOCKED' });
    const host = url.hostname;
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || host.startsWith('[')) { reject(refuse()); return; }
    if (net.isIP(host) && !allow(host, port)) { reject(refuse()); return; }
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      signal, family: 4, agent: false,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; link-reader/1.0)', accept: 'text/html,text/plain,application/json;q=0.8', 'accept-language': 'ko,en;q=0.8,ja;q=0.6', 'accept-encoding': 'gzip, deflate, br' },
      // The connection uses exactly the address checked here.
      lookup: (name, opts, cb) => dns.lookup(name, { family: 4, all: true }, (e, list) => {
        if (e) { cb(e); return; }
        if (!list.length || !list.every((a) => allow(a.address, port))) { cb(refuse()); return; }
        if (opts.all) cb(null, list); else cb(null, list[0].address, 4);
      }),
    }, resolve);
    req.on('error', reject);
    req.on('close', () => reject(new Error('closed'))); // e.g. "101 Switching Protocols": no response, no error
  });
}

async function body(res) {
  const enc = String(res.headers['content-encoding'] || '').toLowerCase();
  const unzip = enc === 'gzip' || enc === 'x-gzip' ? zlib.createGunzip() : enc === 'br' ? zlib.createBrotliDecompress() : enc === 'deflate' ? zlib.createInflate() : null;
  const src = unzip ? pipeline(res, unzip, () => {}) : res;
  const parts = [];
  let size = 0;
  for await (const c of src) {
    parts.push(c);
    size += c.length;
    if (size >= MAX_BYTES) break; // the first part is enough
  }
  return Buffer.concat(parts).subarray(0, MAX_BYTES);
}

function decode(buf, type) {
  const name = /charset=["']?([\w-]+)/i.exec(type)?.[1] || /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(buf.toString('latin1', 0, 4096))?.[1] || 'utf-8';
  try { return new TextDecoder(name).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©' };
const unescape = (s) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (m, hex, dec, name) => {
  if (name) return NAMED[name.toLowerCase()] ?? m;
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
const attr = (s, name) => { const m = new RegExp(`(?:^|\\s)${name}=(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(s); return m ? unescape(m[1] ?? m[2] ?? m[3]).trim() : ''; };
const tidy = (parts) => unescape(parts.join('')).replace(/[^\S\n]+/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

const RAW = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'textarea', 'select']); // skipped whole
const SIDE = new Set(['nav', 'footer', 'aside', 'header']);
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'cite', 'code', 'em', 'font', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'wbr']);

// The ">" that ends the tag at lt, past any inside quotes; just the first one when the quotes make
// no sense. At most 60 quotes are looked at, so a broken page can't make this slow.
function tagEnd(html, lt) {
  const first = html.indexOf('>', lt);
  if (first < 0) return -1;
  const stop = /[>"']/g;
  stop.lastIndex = lt + 1;
  for (let n = 0; n < 60; n++) {
    const m = stop.exec(html);
    if (!m) break;
    if (m[0] === '>') return m.index;
    const q = html.indexOf(m[0], m.index + 1);
    if (q < 0 || q - lt > 20000) break;
    stop.lastIndex = q + 1;
  }
  return first;
}

// Title, dates and readable text of an HTML page. One pass, linear in the size of the page.
export function pageText(html) {
  const meta = {};
  const all = [], main = [], rest = []; // everything / inside <article>, <main> / outside menus
  let title = '', inTitle = false, article = 0, side = 0, at = 0;
  const put = (s) => {
    if (inTitle) { title += s; return; }
    all.push(s);
    if (!side) { rest.push(s); if (article) main.push(s); }
  };
  while (at < html.length) {
    const lt = html.indexOf('<', at);
    if (lt < 0) { put(html.slice(at)); break; }
    if (lt > at) put(html.slice(at, lt).replace(/\s+/g, ' '));
    if (html.startsWith('<!--', lt)) {
      const e = html.indexOf('-->', lt + 4);
      if (e < 0) break;
      at = e + 3;
      continue;
    }
    if (!/[a-z/!?]/i.test(html[lt + 1] || '')) { put('<'); at = lt + 1; continue; }
    const gt = tagEnd(html, lt);
    if (gt < 0) break;
    at = gt + 1;
    const tag = html.slice(lt + 1, gt);
    const end = tag[0] === '/';
    const name = /^\/?([a-z0-9]*)/i.exec(tag)[1].toLowerCase();
    if (RAW.has(name) && !end && !tag.endsWith('/')) {
      const close = new RegExp(`</${name}`, 'gi');
      close.lastIndex = at;
      const m = close.exec(html);
      if (!m) break;
      at = m.index;
      continue;
    }
    const step = end ? -1 : 1;
    if (name === 'title') inTitle = !end && !title;
    else if (name === 'meta') { const k = (attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop')).toLowerCase(); if (k) meta[k] ??= attr(tag, 'content'); }
    else if (name === 'article' || name === 'main') article = Math.max(0, article + step);
    else if (SIDE.has(name)) side = Math.max(0, side + step);
    if (!INLINE.has(name)) put(name === 'td' || name === 'th' ? ' ' : '\n');
  }
  const ld = (k) => new RegExp(`"${k}"\\s*:\\s*"([^"]{4,40})"`).exec(html)?.[1] || '';
  const picks = [tidy(main), tidy(rest)];
  return {
    title: meta['og:title'] || tidy([title]),
    site: meta['og:site_name'] || '',
    published: meta['article:published_time'] || meta.datepublished || ld('datePublished'),
    modified: meta['article:modified_time'] || meta.datemodified || ld('dateModified'),
    about: meta['og:description'] || meta.description || '',
    text: picks.find((s) => s.length >= 200) || tidy(all),
  };
}

// [fork] A bare query token ("?abc", "?YWJj=") can itself be a secret. Otherwise count values, not key lengths.
function shortEcho(target) {
  const hash = target.indexOf('#');
  if (hash >= 0 && target.slice(hash + 1).length > 4) return false;
  const base = hash < 0 ? target : target.slice(0, hash);
  const query = base.indexOf('?');
  return query < 0 || base.slice(query + 1).split('&').every((part) => {
    const value = part.slice(part.indexOf('=') + 1);
    return (/[^=]/.test(value) ? value : part).length <= 4;
  });
}

// {url, title, site, published, modified, about, text, cut}. Throws with .code 'BLOCKED' (not a
// public web address), 'STATUS' (.status), 'TYPE' (not a text page) or a network error.
// allow is replaced only by the tests.
export async function readLink(link, { allow = publicAddress, timeoutMs = TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const shared = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(link) ? link : `https://${link}`); // file:// and the like are refused in get()
  let url = shared, shown = shared;
  const echoes = [];
  for (let hop = 0; ; hop++) {
    const res = await get(url, allow, signal);
    const status = res.statusCode;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.destroy();
      if (hop >= MAX_REDIRECTS) throw Object.assign(new Error('too many redirects'), { code: 'STATUS', status });
      url = new URL(res.headers.location, url);
      // [fork] K111: follow the full URL, but show only query and fragment values shared in chat.
      shown = new URL(url);
      if (shown.search !== shared.search) shown.search = '';
      if (shown.hash !== shared.hash) shown.hash = '';
      const path = url.pathname + url.search, safe = shown.pathname + shown.search;
      // [fork] Keep relative echoes relative and retain only the shared parts.
      const sent = res.headers.location; // as the site wrote it, e.g. without the "/" before "?"
      const base = sent.split('#')[0];
      const absolute = /^[a-z][a-z\d+.-]*:/i.test(sent);
      const clean = absolute ? shown.href : path === safe ? base : base.split('?')[0];
      const echo = (...item) => { // once each: hops often repeat
        item.push(url.hostname);
        if (!echoes.some((e) => e.every((v, i) => v === item[i]))) echoes.push(item);
      };
      if (url.hash && (url.hash !== shown.hash || path !== safe)) {
        echo(path + url.hash, safe + shown.hash);
        echo(sent, !absolute && shown.hash ? clean + sent.slice(base.length) : clean);
      }
      if (path !== safe) {
        echo(path, safe);
        if (base) echo(base, clean);
      }
      continue;
    }
    if (status !== 200) { res.destroy(); throw Object.assign(new Error(`HTTP ${status}`), { code: 'STATUS', status }); }
    const type = String(res.headers['content-type'] || 'text/html');
    if (!/^(text\/(html|plain|markdown|csv)|application\/(xhtml\+xml|json))\b/i.test(type)) { res.destroy(); throw Object.assign(new Error(type.slice(0, 60)), { code: 'TYPE' }); }
    const raw = decode(await body(res), type);
    const page = /html/i.test(type) ? pageText(raw) : { title: '', site: '', published: '', modified: '', about: '', text: raw.trim() };
    // [fork] K111: scrub echoes before truncation. The longest query goes first: a later hop can extend an
    // earlier one, and a full address with the shorter query must not be cut before the longer one is found.
    // [fork] Short values also occur in unrelated URLs and longer query values.
    const boundary = (c) => !c || /[\s"'`“”‘’()<>\[\]{}:=,;|]/.test(c);
    const goesOn = (s) => /^[.,;:!]*[\w%&=+~/#?@$*-]/.test(s); // "?v=2" in "?v=20", but not in "?v=2."
    const ends = (s, hash) => /^&(?:quot|apos|lt|gt|#0*3[49]|#x2[27]);/i.test(s) || (!hash && /^[&#]/.test(s)); // the value is over
    // [fork] Pages also write "&" escaped and non-ASCII addresses decoded.
    const amps = ['&', '&amp;', '&#38;', '&#038;', '&#x26;'].filter((amp) => amp === '&' || Object.values(page).some((v) => v.includes(amp)));
    const query = (s) => s.search(/[?#]/);
    const tail = (s) => s.length - query(s);
    for (const [target, safe, host] of echoes.sort((a, b) => tail(b[0]) - tail(a[0]) || b[0].length - a[0].length)) {
      const names = [host, domainToUnicode(host)].map((h) => h.replace(/[^\w-]/g, '\\$&')).join('|');
      const onHost = new RegExp(`(?:^|[^\\w.-])(?:${names})(?::\\d+)?$`, 'i'); // with or without scheme and port
      const at = query(target), absolute = /^https?:/i.test(target);
      for (const form of new Set([target, plain(target.slice(0, at)) + target.slice(at), target.slice(0, at) + plain(target.slice(at)), plain(target)])) {
        const limited = shortEcho(target) || shortEcho(form);
        for (const amp of form.includes('&') ? amps : ['&']) {
          const written = form.replaceAll('&', amp);
          for (const k of Object.keys(page)) page[k] = page[k].replaceAll(written, (match, i, text) => {
            const next = text.slice(i + match.length, i + match.length + 9);
            if (limited && ((goesOn(next) && !ends(next, target.includes('#')))
              || (!absolute && !boundary(text[i - 1]) && !onHost.test(text.slice(Math.max(0, i - 300), i))))) return match;
            return form.startsWith(target.slice(0, at)) ? safe : plain(safe);
          });
        }
      }
    }
    const short = (s) => s.replace(/\s+/g, ' ').slice(0, 300);
    return { url: shown.href, ...Object.fromEntries(['title', 'site', 'published', 'modified', 'about'].map((k) => [k, short(page[k])])),
      text: page.text.slice(0, MAX_TEXT), cut: page.text.length > MAX_TEXT };
  }
}

// What "fetch" hands over. t: the room's texts (server.mjs).
export async function openLink(link, messages, t, opts) {
  const url = plain(String(link ?? '').trim().slice(0, 2000));
  const say = (text) => ({ rel: t.linkTitle(url.slice(0, 200)), text });
  if (!sharedLink(messages, url)) return say(t.linkNotShared);
  try {
    const p = await readLink(url, opts);
    const head = [p.title, p.site, p.url, t.linkDates(p.published, p.modified), p.about].filter(Boolean).join('\n');
    return say(`${t.linkNote}\n${head}\n\n${p.text.length < 200 ? `${t.linkThin}\n` : ''}${p.text}${p.cut ? `\n${t.linkCut}` : ''}`);
  } catch (e) {
    return say(t.linkFail(e.code === 'BLOCKED' ? t.linkBlocked : e.code === 'STATUS' ? `HTTP ${e.status}` : e.code === 'TYPE' ? t.linkType : /abort|timeout/i.test(`${e.name} ${e.message}`) ? t.linkSlow : String(e.code || 'error')));
  }
}
