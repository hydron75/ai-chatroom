// [fork] DNS rebinding guard for the local listener.
// The room binds to 127.0.0.1, but a web page on another site can point its own domain at
// 127.0.0.1 (DNS rebinding). The browser then sends Host/Origin = that domain, which passes
// trustedPost() (Origin === Host) and lets the page read /api/state or call the API.
// Allow only Host values a rebinding page cannot produce: localhost names and IP literals.
// The external listener has its own login gate and does not use this.

import net from 'node:net';

export function hostName(header) {
  if (typeof header !== 'string' || !header) return null;
  const h = header.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end < 0) return null;
    const rest = h.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return h.slice(1, end);
  }
  const i = h.lastIndexOf(':');
  if (i >= 0) {
    if (!/^\d{1,5}$/.test(h.slice(i + 1))) return null;
    return h.slice(0, i);
  }
  return h;
}

export function isLocalHost(header) {
  const name = hostName(header);
  if (!name) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  return net.isIP(name) !== 0;
}
