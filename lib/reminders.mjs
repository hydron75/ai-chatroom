// [fork] "schedule": messages a member promised to post at a set time, kept in
// data/reminders.json so a restart does not lose them. The server posts the text as that member
// when the time comes; no model is called for it.
import fs from 'node:fs';
import path from 'node:path';

const MAX_PENDING = 30;
const MAX_AHEAD_MS = 366 * 86400000;

export class Reminders {
  constructor(root) {
    this.file = path.join(root, 'data', 'reminders.json');
    this.next = 1;
    this.list = []; // {id, by, at (ms), text}, earliest first
    if (!fs.existsSync(this.file)) return;
    const raw = fs.readFileSync(this.file, 'utf8');
    try {
      const d = JSON.parse(raw);
      this.next = d.next;
      this.list = d.list.filter((r) => Number.isFinite(r.at) && r.text);
      if (!Number.isInteger(this.next)) throw new Error('no next id');
    } catch { // keep the damaged file for a look instead of writing over it
      fs.renameSync(this.file, path.join(root, 'data', `reminders.broken-${Date.now()}.json`));
      this.next = 1;
      this.list = [];
    }
  }

  save() {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ next: this.next, list: this.list }));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  // at: "2026-12-19T10:00", this computer's time. Throws 'time' | 'past' | 'far' | 'text' | 'full'.
  add(by, { at, text } = {}, now = Date.now()) {
    const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(?::\d\d)?)$/.exec(String(at ?? '').trim());
    const ms = m ? new Date(`${m[1]}T${m[2]}`).getTime() : NaN;
    if (Number.isNaN(ms)) throw new Error('time');
    if (ms <= now) throw new Error('past');
    if (ms > now + MAX_AHEAD_MS) throw new Error('far');
    const body = String(text ?? '').trim().slice(0, 500);
    if (!body) throw new Error('text');
    if (this.list.length >= MAX_PENDING) throw new Error('full');
    const r = { id: this.next++, by, at: ms, text: body };
    this.list.push(r);
    this.list.sort((a, b) => a.at - b.at);
    this.save();
    return r;
  }

  // Any member may cancel any of them: the owner asks whoever is around. null = no such number.
  cancel(id) {
    const i = this.list.findIndex((r) => r.id === Number(id));
    if (i < 0) return null;
    const [r] = this.list.splice(i, 1);
    this.save();
    return r;
  }

  // Takes out what is due. Saved before posting, so a crash can't post the same one again and again.
  due(now = Date.now()) {
    const out = this.list.filter((r) => r.at <= now);
    if (out.length) {
      this.list = this.list.filter((r) => r.at > now);
      this.save();
    }
    return out;
  }
}
