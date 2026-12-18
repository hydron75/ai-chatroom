// [fork] history_search: find old room messages by keyword. Pure function over store.messages.

const HITS = 8;
const TEXT_MAX = 300;
const p2 = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s ?? '').normalize('NFC').toLowerCase();

const haystack = (m) => norm([m.text, m.attach?.path, m.attach?.desc, m.attach?.prompt].filter(Boolean).join(' '));

// Every word of the query must appear. Newest HITS matches, each with the message before and
// after it, oldest first. skipLast: messages at the end the member already sees in its turn.
export function searchHistory(messages, query, { skipLast = 0, nameOf = (id) => id } = {}) {
  const words = norm(query).split(/\s+/).filter(Boolean);
  const pool = messages.slice(0, Math.max(0, messages.length - skipLast)).filter((m) => m.from !== 'system');
  if (!words.length) return { total: 0, shown: 0, text: '' };
  const found = [];
  pool.forEach((m, i) => { const h = haystack(m); if (words.every((w) => h.includes(w))) found.push(i); });
  const hits = new Set(found.slice(-HITS));
  const show = [...new Set([...hits].flatMap((i) => [i - 1, i, i + 1]))].filter((i) => pool[i]).sort((a, b) => a - b);
  const lines = [];
  show.forEach((i, n) => {
    if (n && show[n - 1] !== i - 1) lines.push('…');
    const m = pool[i];
    const d = new Date(m.ts);
    const body = [m.text, m.attach && `[${m.attach.path}]`].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    lines.push(`${hits.has(i) ? '▶' : ' '} #${m.id} ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} ${nameOf(m.from)}: ${body.length > TEXT_MAX ? `${body.slice(0, TEXT_MAX)}…` : body}`);
  });
  return { total: found.length, shown: hits.size, text: lines.join('\n') };
}
