// [fork] Build history for the shared world (lib/world.mjs): who changed what, and undo.
// One turn's building = one batch, appended to data/world-history.jsonl:
//   {seq, by, at, text, items: [[kind, key, before, after]], undoOf?}
// kind: 'b' block ("x,y,z"), 's' sign ("x,y,z"), 'd' member-made block (its name). null = nothing there.
// "Was it changed afterwards?" is decided by seq, never by time.

import fs from 'node:fs';

const KEEP_BATCHES = 300;
const KEEP_ITEMS = 200000;

export const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export class WorldHistory {
  constructor(file, historySeq) { // [fork] K062: only the saved world's batches can be undone.
    this.file = file;
    this.batches = [];
    this.seq = historySeq ?? 0;
    this.dirty = false;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; } // [fork] K063: never restart numbering on a read error.
    const lines = raw.split('\n').filter(Boolean);
    this.lines = lines.length;
    for (const l of lines) {
      try {
        const b = JSON.parse(l);
        if (Number.isSafeInteger(b.reservedSeq)) { // [fork] K062: a number only, never undoable.
          this.seq = Math.max(this.seq, b.reservedSeq);
          this.lines--;
          continue;
        }
        if (!Number.isInteger(b.seq)) continue; // [fork] reserve before checking items
        this.seq = Math.max(this.seq, b.seq); // [fork] K062: even discarded numbers stay reserved.
        if (!Array.isArray(b.items) || !b.items.every((item) => Array.isArray(item)
          && ['b', 's', 'd'].includes(item[0]) && typeof item[1] === 'string')) continue; // [fork]
        if (historySeq == null || b.seq <= historySeq) this.batches.push(b);
      } catch { /* a line cut off by a crash */ }
    }
    this.trim();
    if (this.batches.length !== this.lines || (raw && !raw.endsWith('\n'))) this.rewrite(); // [fork] K062: never append to an unfinished line
  }

  rewrite() {
    // [fork] K062: reserve discarded numbers in the same atomic rewrite, even if world.json is locked.
    const lines = this.batches.map((b) => `${JSON.stringify(b)}\n`);
    if (this.seq > (this.batches.at(-1)?.seq ?? 0)) lines.push(`${JSON.stringify({ reservedSeq: this.seq })}\n`);
    fs.writeFileSync(`${this.file}.tmp`, lines.join(''));
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.lines = this.batches.length;
    this.dirty = false; // [fork] K062
  }

  trim() {
    let items = this.batches.reduce((n, b) => n + b.items.length, 0);
    while (this.batches.length > 1 && (this.batches.length > KEEP_BATCHES || items > KEEP_ITEMS)) items -= this.batches.shift().items.length;
  }

  add(batch) {
    const b = { seq: ++this.seq, at: Date.now(), ...batch };
    this.batches.push(b);
    this.trim();
    this.flush(b);
    return b;
  }

  // [fork] K062: a failed append may have written part of a line. Replace the whole log next time.
  flush(b) {
    try {
      if (this.dirty) return this.rewrite();
      if (!b) return;
      fs.appendFileSync(this.file, `${JSON.stringify(b)}\n`);
      if (++this.lines > KEEP_BATCHES * 2) this.rewrite();
    } catch (e) {
      this.dirty = true;
      console.error(`[world] could not save the build history: ${e.message}`);
    }
  }

  // Undone, with nothing of it left to take back. (Skipped spots can come free again once
  // the build on top of them is undone too.)
  undone(b, owner = this.owners()) {
    return this.batches.some((u) => u.undoOf === b.seq) && !b.items.some(([kind, key]) => owner(kind, key) === b.seq);
  }
  find(seq) { return this.batches.find((b) => b.seq === seq && !b.undoOf); }
  lastOf(by) { return this.batches.findLast((b) => b.by === by && !b.undoOf); }

  // Which batch each key currently belongs to. An undo hands a key back to the batch
  // before the one it took away, so undoing B and then A works.
  owners() {
    const stacks = new Map();
    for (const b of this.batches) for (const [kind, key] of b.items) {
      const k = `${kind}:${key}`;
      const s = stacks.get(k) || stacks.set(k, []).get(k);
      if (b.undoOf) s.pop(); else s.push(b.seq);
    }
    return (kind, key) => stacks.get(`${kind}:${key}`)?.at(-1);
  }
}
