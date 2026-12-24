// [fork] "schedule": messages a member promised to post at a set time, kept in
// data/reminders.json so a restart does not lose them. The server posts the text as that member
// when the time comes; no model is called for it.
import fs from 'node:fs';
import path from 'node:path';

const MAX_PENDING = 30;
const MAX_TEXT = 1000;
const MAX_AHEAD_MS = 366 * 86400000;

export class Reminders {
  constructor(root) {
    this.file = path.join(root, 'data', 'reminders.json');
    this.next = 1;
    this.list = []; // {id, by, at (ms), text}, earliest first
    if (!fs.existsSync(this.file)) return;
    const raw = fs.readFileSync(this.file, 'utf8');
    const backup = path.join(root, 'data', `reminders.broken-${Date.now()}.json`); // [fork] K045
    let skipped;
    try {
      const d = JSON.parse(raw);
      this.next = d.next;
      if (!Number.isInteger(this.next)) throw new Error('no next id');
      // [fork] K045: prompt building needs string text. One bad entry must not discard its neighbours.
      this.list = d.list.filter((r) => {
        if (!Number.isSafeInteger(r?.id) || r.id < 1 || typeof r.by !== 'string' || !r.by.trim()
          || !Number.isFinite(r.at) || !Number.isFinite(new Date(r.at).getTime())) return false;
        if (Number.isFinite(r.text)) r.text = String(r.text);
        return typeof r.text === 'string' && r.text.trim();
      });
      this.next = Math.max(1, this.next, ...this.list.map((r) => r.id + 1));
      skipped = d.list.length - this.list.length;
    } catch { // keep the damaged file for a look instead of writing over it
      fs.renameSync(this.file, backup);
      this.next = 1;
      this.list = [];
      return;
    }
    if (skipped) {
      fs.copyFileSync(this.file, backup);
      this.save(); // so the next start does not make another copy
      console.warn(`[reminders] skipped ${skipped} damaged entries, kept the original as ${backup}`);
    }
  }

  save() {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ next: this.next, list: this.list }));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  // at: "2026-12-19T10:00", this computer's time.
  // Throws 'time' | 'past' | 'far' | 'text' | 'long' | 'full', or why it could not be saved.
  add(by, { at, text } = {}, now = Date.now()) {
    const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d)?)$/.exec(String(at ?? '').trim());
    const ms = m ? new Date(`${m[1]}T${m[2]}`).getTime() : NaN;
    if (Number.isNaN(ms) || new Date(ms).getDate() !== Number(m[1].slice(8))) throw new Error('time');
    if (ms <= now) throw new Error('past');
    if (ms > now + MAX_AHEAD_MS) throw new Error('far');
    const body = String(text ?? '').trim();
    if (!body) throw new Error('text');
    if (body.length > MAX_TEXT) throw new Error('long');
    if (this.list.length >= MAX_PENDING) throw new Error('full');
    const r = { id: this.next++, by, at: ms, text: body };
    this.keep([...this.list, r].sort((a, b) => a.at - b.at));
    return r;
  }

  // Changes the list only if it could be saved.
  keep(list) {
    const old = this.list;
    this.list = list;
    try { this.save(); } catch (e) { this.list = old; throw e; }
  }

  // Any member may cancel any of them: the owner asks whoever is around. null = no such number.
  cancel(id) {
    const n = typeof id === 'boolean' ? NaN : Number(String(id).replace('#', ''));
    const r = this.list.find((x) => x.id === n);
    if (!r) return null;
    this.keep(this.list.filter((x) => x !== r));
    return r;
  }

  // Takes out what is due. Saved before posting, so a crash can't post the same one again and again.
  due(now = Date.now()) {
    const out = this.list.filter((r) => r.at <= now);
    if (out.length) {
      this.list = this.list.filter((r) => r.at > now);
      try { this.save(); } catch (e) { // still post them; they may come once more after a restart
        console.error(`[reminders] could not save: ${e.message}`);
      }
    }
    return out;
  }
}
