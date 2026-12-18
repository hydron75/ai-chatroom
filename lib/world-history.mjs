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
  constructor(file) {
    this.file = file;
    this.batches = [];
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { /* none yet */ }
    for (const l of lines) {
      try {
        const b = JSON.parse(l);
        if (Number.isInteger(b.seq) && Array.isArray(b.items)) this.batches.push(b);
      } catch { /* a line cut off by a crash */ }
    }
    this.seq = this.batches.at(-1)?.seq ?? 0;
    this.trim();
    this.lines = lines.length;
    if (this.batches.length !== lines.length) this.rewrite();
  }

  rewrite() {
    fs.writeFileSync(`${this.file}.tmp`, this.batches.map((b) => `${JSON.stringify(b)}\n`).join(''));
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.lines = this.batches.length;
  }

  trim() {
    let items = this.batches.reduce((n, b) => n + b.items.length, 0);
    while (this.batches.length > 1 && (this.batches.length > KEEP_BATCHES || items > KEEP_ITEMS)) items -= this.batches.shift().items.length;
  }

  add(batch) {
    const b = { seq: ++this.seq, at: Date.now(), ...batch };
    this.batches.push(b);
    this.trim();
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(b)}\n`);
      if (++this.lines > KEEP_BATCHES * 2) this.rewrite();
    } catch (e) { // the build itself stands; only this record may be missing after a restart
      console.error(`[world] could not save the build history: ${e.message}`);
    }
    return b;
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
