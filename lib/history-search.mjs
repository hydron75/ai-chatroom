// [fork] history_search: find old room messages by keyword. Pure function over store.messages.

const HITS = 8;
const TEXT_MAX = 300;
const p2 = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s ?? '').normalize('NFC').toLowerCase();

// What a message says, with its attachment: path, then the photo description or drawing prompt.
const bodyOf = (m) => [m.text, m.attach && `[${[m.attach.path, m.attach.desc || m.attach.prompt].filter(Boolean).join(': ')}]`]
  .filter(Boolean).join(' ').normalize('NFC').replace(/\s+/g, ' ');

// TEXT_MAX characters, starting a little before the first matched word when it is further in.
function cut(body, words) {
  const at = Math.min(...words.map((w) => body.toLowerCase().indexOf(w)).filter((i) => i >= 0), body.length);
  const from = at < body.length && at > TEXT_MAX - 50 ? at - 50 : 0;
  return `${from ? '…' : ''}${body.slice(from, from + TEXT_MAX)}${body.length > from + TEXT_MAX ? '…' : ''}`;
}

// Every word of the query must appear. Newest HITS matches, each with the message before and
// after it, oldest first. skipLast: messages at the end the member already sees in its turn.
export function searchHistory(messages, query, { skipLast = 0, nameOf = (id) => id } = {}) {
  const words = norm(query).split(/\s+/).filter(Boolean);
  const pool = messages.slice(0, Math.max(0, messages.length - skipLast)).filter((m) => m.from !== 'system');
  if (!words.length) return { total: 0, shown: 0, text: '' };
  const found = [];
  pool.forEach((m, i) => { const h = norm(bodyOf(m)); if (words.every((w) => h.includes(w))) found.push(i); });
  const hits = new Set(found.slice(-HITS));
  const show = [...new Set([...hits].flatMap((i) => [i - 1, i, i + 1]))].filter((i) => pool[i]).sort((a, b) => a - b);
  const lines = [];
  show.forEach((i, n) => {
    if (n && show[n - 1] !== i - 1) lines.push('…');
    const m = pool[i];
    const d = new Date(m.ts);
    lines.push(`${hits.has(i) ? '▶' : ' '} #${m.id} ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} ${nameOf(m.from)}: ${cut(bodyOf(m), hits.has(i) ? words : [])}`);
  });
  return { total: found.length, shown: hits.size, text: lines.join('\n') };
}
