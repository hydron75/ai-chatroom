// Shared building world: a small voxel grid the members build in together.
// Flat grass ground at y=0 that can't be removed; blocks go at y=1..H-1.
// State lives in data/world.json; the server broadcasts changes to the 3D viewer
// (public/world.html) and describes the world to the AIs as text.

import fs from 'node:fs';
import path from 'node:path';
import { pick } from './i18n.mjs';
import { WorldHistory, same } from './world-history.mjs'; // [fork]

export const SIZE = { x: 48, y: 32, z: 48 };

// name -> [map letter, color]. Letters are what the AIs see in world_look maps.
export const PALETTE = {
  stone: ['s', '#9a9da3'],
  cobble: ['c', '#76787d'],
  dirt: ['d', '#8b5a2b'],
  grass: ['g', '#5fa04e'],
  sand: ['a', '#e2d39b'],
  log: ['w', '#7a5230'],
  planks: ['p', '#c8a063'],
  leaves: ['l', '#3f8f3a'],
  brick: ['b', '#b5533c'],
  glass: ['G', '#cfeefc'],
  water: ['W', '#3d7fd8'],
  snow: ['n', '#f5f7fa'],
  gold: ['o', '#f2c230'],
  lamp: ['L', '#ffe9a0'],
  white: ['h', '#ececec'],
  black: ['k', '#26272b'],
  red: ['r', '#d23c3c'],
  orange: ['O', '#e8872e'],
  yellow: ['y', '#e8d23c'],
  green: ['e', '#3fbf5f'],
  blue: ['u', '#3c5fd2'],
  purple: ['v', '#8a4fd0'],
  pink: ['i', '#f28fb8'],
  // textured in the viewer
  bookshelf: ['B', '#8b5a2b'],
  door: ['D', '#9a6a3a'], // always a thin panel; members walk through it
};
const NAMES = Object.keys(PALETTE);
const LETTER = Object.fromEntries(NAMES.map((n) => [n, PALETTE[n][0]]));

// Stored block value: "name", "name/slab", "name/stair/<n|e|s|w>", "door/<x|z>".
export const SHAPES = ['slab', 'stair'];
const FACINGS = ['n', 'e', 's', 'w'];
export const parseBlock = (v) => {
  const [type, shape, facing] = String(v).split('/');
  if (type === 'door') return { type, shape: 'door', facing: shape || '' };
  return { type, shape: shape || 'full', facing: facing || '' };
};

// Member-made blocks (block_define): an 8x8 pixel picture on every face.
const MAX_CUSTOM = 40;
const CUSTOM_NAME = /^[a-z][a-z0-9_]{1,19}$/;
const MAX_SIGNS = 60;
const MAX_SIGN_CHARS = 24;

const MAX_OPS = 60;          // entries per turn
const MAX_FILL = 4096;       // blocks in one fill/hollow/remove box
const MAX_CHANGES = 12000;   // blocks changed per turn
const MAX_BLOCKS = 80000;    // whole world

const key = (x, y, z) => `${x},${y},${z}`;
const inside = (x, y, z) => x >= 0 && x < SIZE.x && z >= 0 && z < SIZE.z && y >= 1 && y < SIZE.y;
const int = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : NaN);
// [fork] Only numbers and nonblank numeric strings are coordinate components.
const coord = (v) => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return Number.isFinite(n) ? n : NaN;
};

// Texts the members read: validation errors, the build log, the summary and world_look maps.
// Coordinates, letters and the map layout are the same in every language.
const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const T = {
  ko: {
    badName: '이름은 영어 소문자·숫자·_로 2~20자 (예: moss_brick)',
    builtIn: (n) => `${n}은 원래 있는 블록이야`,
    customMax: (max) => `직접 만든 블록은 ${max}개까지야`,
    badColor: (c) => `색 "${c}"은 #rrggbb 형식이어야 해`,
    colorCount: 'colors에 글자→색을 1~12개 넣어 (예: {"a": "#556b2f"})',
    pixelRows: 'pixels는 8글자짜리 줄 8개야',
    dotNeedsClear: '"."(빈칸)는 clear: true일 때만 돼',
    pixelNoColor: (ch) => `pixels의 "${ch}"가 colors에 없어`,
    unknownBlock: (v, names) => `모르는 블록 "${v}" (쓸 수 있는 것: ${names})`,
    doorFacing: 'door의 facing은 x(동서로 뻗은 문) 또는 z(남북으로 뻗은 문)',
    unknownShape: (s) => `모르는 모양 "${s}" (full, slab, stair)`,
    stairFacing: 'stair의 facing은 n, e, s, w (높은 쪽 방향)',
    badPoint: (label) => `${label} 좌표가 이상해`,
    boxMax: (max, vol) => `한 번에 ${max}칸까지야 (${vol}칸)`,
    outside: (x, y, z) => `월드 밖 (${x},${y},${z})`,
    signMax: (max) => `간판은 ${max}개까지야`,
    signFacing: '간판 facing은 n, e, s, w (글자가 보이는 쪽)',
    outsideRange: (x, y, z, mx, my) => `월드 밖 (${x},${y},${z}). x,z는 0~${mx}, y는 1~${my}`,
    unknownOp: (k) => `모르는 작업 "${k}" (place, fill, hollow, remove, sign)`,
    turnMax: (max) => `한 턴에 ${max}칸까지만 바뀌어서 나머지는 안 됐어`,
    placed: (n) => `${n}칸 새로 놓음`,
    replaced: (n) => `${n}칸 덮어씀`, // [fork]
    unchanged: (n) => `${n}칸 그대로`,
    opsMax: (max, n) => `한 턴에 ${max}개까지라서 뒤의 작업 ${n}개는 안 됐어. 다음 턴에 이어서 해`,
    undoNone: '되돌릴 건축이 없어',
    undoTwice: '그 건축은 이미 되돌렸어',
    undid: (seq, n) => `건축 #${seq} 되돌림: ${n}곳 복구`,
    undoSkipped: (n, list) => `, ${n}곳은 건너뜀(그 뒤에 바뀌었거나 쓰는 중: ${list})`,
    removed: (n) => `${n}칸 지움`,
    signs: (n) => `간판 ${n}개`,
    sep: ', ',
    me: '(나)',
    size: (mx, mz, my) => `크기 x 0~${mx}, z 0~${mz}, 높이 y 1~${my} (y=0은 잔디 땅). `,
    blocks: (n) => `블록 ${n}개`,
    span: (lo, hi) => ` · 쓰인 범위 (${lo})~(${hi})`,
    kinds: '종류',
    signList: '간판',
    more: (n) => ` …외 ${n}개`,
    custom: '직접 만든 블록',
    glow: ', 빛남',
    clear: ', 투명',
    positions: '캐릭터 위치(x,z)',
    recent: '최근 작업',
    legend: (letters) => `글자: ${letters} *=직접 만든 블록 .=빈칸 (반블록·계단은 재료 글자로 보여)`,
    layer: (y, xa, xb, za, zb) => `[층 y=${y}] x ${xa}~${xb}, z ${za}~${zb}`,
    top: (xa, xb, za, zb) => `[위에서 본 지도] x ${xa}~${xb}, z ${za}~${zb}. 맨 위 블록 글자와 높이(0~9, a=10 … v=31, .=맨땅)`,
  },
  en: {
    badName: 'The name must be 2-20 lowercase letters, digits or _ (e.g. moss_brick)',
    builtIn: (n) => `${n} is already a built-in block`,
    customMax: (max) => `Up to ${max} custom blocks`,
    badColor: (c) => `Color "${c}" must be #rrggbb`,
    colorCount: 'Put 1-12 letter→color pairs in colors (e.g. {"a": "#556b2f"})',
    pixelRows: 'pixels must be 8 rows of 8 characters',
    dotNeedsClear: '"." (empty) only works with clear: true',
    pixelNoColor: (ch) => `"${ch}" in pixels is not in colors`,
    unknownBlock: (v, names) => `Unknown block "${v}" (you can use: ${names})`,
    doorFacing: 'door facing is x (a door running east-west) or z (a door running north-south)',
    unknownShape: (s) => `Unknown shape "${s}" (full, slab, stair)`,
    stairFacing: 'stair facing is n, e, s or w (the high side)',
    badPoint: (label) => `"${label}" coordinates look wrong`,
    boxMax: (max, vol) => `Up to ${max} cells at once (${many(vol, 'cell')})`,
    outside: (x, y, z) => `Outside the world (${x},${y},${z})`,
    signMax: (max) => `Up to ${max} signs`,
    signFacing: 'sign facing is n, e, s or w (the side the text faces)',
    outsideRange: (x, y, z, mx, my) => `Outside the world (${x},${y},${z}). x,z are 0~${mx}, y is 1~${my}`,
    unknownOp: (k) => `Unknown op "${k}" (place, fill, hollow, remove, sign)`,
    turnMax: (max) => `Only ${max} cells can change per turn, so the rest didn't happen`,
    placed: (n) => `placed ${many(n, 'new block')}`,
    replaced: (n) => `replaced ${many(n, 'block')}`, // [fork]
    unchanged: (n) => `${n} unchanged`,
    opsMax: (max, n) => `Up to ${max} operations per turn, so the last ${n} didn't happen. Continue next turn`,
    undoNone: 'There is no build to undo',
    undoTwice: 'That build was already undone',
    undid: (seq, n) => `undid build #${seq}: ${many(n, 'spot')} restored`,
    undoSkipped: (n, list) => `, ${n} skipped (changed later or in use: ${list})`,
    removed: (n) => `removed ${many(n, 'block')}`,
    signs: (n) => many(n, 'sign'),
    sep: ', ',
    me: '(you)',
    size: (mx, mz, my) => `Size x 0~${mx}, z 0~${mz}, height y 1~${my} (y=0 is the grass ground). `,
    blocks: (n) => many(n, 'block'),
    span: (lo, hi) => ` · used area (${lo})~(${hi})`,
    kinds: 'Types',
    signList: 'Signs',
    more: (n) => ` …and ${n} more`,
    custom: 'Custom blocks',
    glow: ', glows',
    clear: ', see-through',
    positions: 'Positions (x,z)',
    recent: 'Recent work',
    legend: (letters) => `Letters: ${letters} *=custom block .=empty (slabs and stairs show their material's letter)`,
    layer: (y, xa, xb, za, zb) => `[Layer y=${y}] x ${xa}~${xb}, z ${za}~${zb}`,
    top: (xa, xb, za, zb) => `[Top view] x ${xa}~${xb}, z ${za}~${zb}. Top block letter and height (0~9, a=10 … v=31, .=bare ground)`,
  },
  ja: {
    badName: '名前は英小文字・数字・_で2~20文字(例: moss_brick)',
    builtIn: (n) => `${n}は元からあるブロックだよ`,
    customMax: (max) => `自作ブロックは${max}個まで`,
    badColor: (c) => `色 "${c}" は #rrggbb 形式にして`,
    colorCount: 'colorsに文字→色を1~12個入れて(例: {"a": "#556b2f"})',
    pixelRows: 'pixelsは8文字の行を8つにして',
    dotNeedsClear: '"."(空き)は clear: true のときだけ使える',
    pixelNoColor: (ch) => `pixelsの"${ch}"がcolorsにない`,
    unknownBlock: (v, names) => `知らないブロック "${v}" (使えるもの: ${names})`,
    doorFacing: 'doorのfacingは x(東西に延びるドア)か z(南北に延びるドア)',
    unknownShape: (s) => `知らない形 "${s}" (full, slab, stair)`,
    stairFacing: 'stairのfacingは n, e, s, w (高い側の向き)',
    badPoint: (label) => `${label}の座標がおかしい`,
    boxMax: (max, vol) => `一度に${max}マスまで(${vol}マス)`,
    outside: (x, y, z) => `ワールドの外 (${x},${y},${z})`,
    signMax: (max) => `看板は${max}個まで`,
    signFacing: '看板のfacingは n, e, s, w (文字が見える側)',
    outsideRange: (x, y, z, mx, my) => `ワールドの外 (${x},${y},${z})。x,zは0~${mx}、yは1~${my}`,
    unknownOp: (k) => `知らない操作 "${k}" (place, fill, hollow, remove, sign)`,
    turnMax: (max) => `1ターンで変えられるのは${max}マスまでだから、残りはできなかった`,
    placed: (n) => `新しく${n}マス置いた`,
    replaced: (n) => `${n}マス上書き`, // [fork]
    unchanged: (n) => `${n}マスはそのまま`,
    opsMax: (max, n) => `1ターン${max}個までだから、後ろの作業${n}個はできなかった。次のターンで続けて`,
    undoNone: '元に戻せる建築がない',
    undoTwice: 'その建築はもう元に戻した',
    undid: (seq, n) => `建築 #${seq} を元に戻した: ${n}か所復元`,
    undoSkipped: (n, list) => `、${n}か所はスキップ(その後に変わったか使用中: ${list})`,
    removed: (n) => `${n}マス消した`,
    signs: (n) => `看板${n}個`,
    sep: '、',
    me: '(自分)',
    size: (mx, mz, my) => `サイズ x 0~${mx}, z 0~${mz}, 高さ y 1~${my} (y=0は草の地面)。`,
    blocks: (n) => `ブロック${n}個`,
    span: (lo, hi) => ` · 使われてる範囲 (${lo})~(${hi})`,
    kinds: '種類',
    signList: '看板',
    more: (n) => ` …ほか${n}個`,
    custom: '自作ブロック',
    glow: ', 光る',
    clear: ', 透明',
    positions: 'キャラの位置(x,z)',
    recent: '最近の作業',
    legend: (letters) => `文字: ${letters} *=自作ブロック .=空き (ハーフブロック・階段は素材の文字で表示)`,
    layer: (y, xa, xb, za, zb) => `[層 y=${y}] x ${xa}~${xb}, z ${za}~${zb}`,
    top: (xa, xb, za, zb) => `[上から見た地図] x ${xa}~${xb}, z ${za}~${zb}。一番上のブロックの文字と高さ(0~9, a=10 … v=31, .=地面)`,
  },
};
const tx = () => pick(T);

export class World {
  constructor(home, ids) {
    this.file = path.join(home, 'data', 'world.json');
    const saved = readWorld(this.file); // [fork]
    // [fork] K062: older or set-aside worlds have no cutoff.
    const seq = Number.isSafeInteger(saved.historySeq) && saved.historySeq >= 0 ? saved.historySeq : undefined;
    this.history = new WorldHistory(path.join(home, 'data', 'world-history.jsonl'), seq);
    this.batch = null; // [fork] changes of the turn being applied (see begin/commit)
    this.blocks = new Map(Object.entries(saved.blocks || {})); // "x,y,z" -> block name
    this.avatars = saved.avatars || {};
    this.log = saved.log || []; // recent ops: {by, at, text}
    this.custom = saved.custom || {}; // name -> {pixels: [8 strings], colors: {ch: '#rrggbb'}, glow, clear, by}
    this.signs = saved.signs || {}; // "x,y,z" -> {text, facing, width, bg, color, glow, by}
    // Spawn points near the corners, facing the middle.
    const spawn = [[6, 6], [41, 6], [6, 41], [41, 41]];
    ids.forEach((id, i) => { this.avatars[id] ??= { x: spawn[i % 4][0], z: spawn[i % 4][1] }; });
    this.saveTimer = null;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 400);
  }
  // [fork] Write now: to a temp file first, so a crash never leaves half a world.json.
  flush() {
    if (!this.saveTimer && !this.history.dirty) return; // [fork] K062: also retry on shutdown.
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.history.flush(); // [fork] K062: commit and undo both append before saving the world.
    try {
      this.write();
      if (!this.history.dirty) return;
    } catch (e) { // e.g. the file is held open on Windows: try again in a while
      console.error(`[world] could not save: ${e.message}`);
    }
    this.saveTimer = setTimeout(() => this.flush(), 5000);
  }
  write() {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ historySeq: this.history.seq, // [fork] K062
      blocks: Object.fromEntries(this.blocks), avatars: this.avatars, log: this.log.slice(-60), custom: this.custom, signs: this.signs }));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  // [fork] History: everything changed between begin() and commit() is one batch.
  begin(by) { this.batch = { by, items: new Map(), text: [] }; }
  note(kind, key, before, after) {
    const k = `${kind}:${key}`;
    const old = this.batch?.items.get(k);
    this.batch?.items.set(k, [kind, key, old ? old[2] : before ?? null, after ?? null]);
  }
  commit() {
    const b = this.batch;
    this.batch = null;
    const items = [...(b?.items.values() || [])].filter(([, , before, after]) => !same(before, after));
    if (!items.length) return null;
    const batch = this.history.add({ by: b.by, text: b.text.join(' · '), items });
    this.flush(); // history and world go to disk together
    return batch;
  }
  recentBuilds(n) {
    const owner = this.history.owners();
    return this.history.batches.filter((b) => !b.undoOf).slice(-n).reverse()
      .map((b) => ({ seq: b.seq, by: b.by, at: b.at, text: b.text, undone: this.history.undone(b, owner) }));
  }
  // Take back one batch (its seq), or with no seq the last one `by` made. Spots a later batch
  // touched stay as they are. Returns {text, changes, signs, custom} for the viewers.
  undo(by, seq) {
    const t = tx();
    const target = seq == null ? this.history.lastOf(by) : this.history.find(seq);
    if (!target) throw new Error(t.undoNone);
    const owner = this.history.owners();
    if (this.history.undone(target, owner)) throw new Error(t.undoTwice);
    const items = [];
    const skipped = [];
    const already = new Set(this.history.batches.filter((b) => b.undoOf === target.seq).flatMap((b) => b.items.map(([kind, key]) => `${kind}:${key}`)));
    const out = { changes: [], signs: false, custom: false };
    // Member-made blocks last: one that is new in this batch can only go once nothing uses it.
    for (const [kind, key, before, after] of [...target.items].sort((a, b) => (a[0] === 'd') - (b[0] === 'd'))) {
      if (already.has(`${kind}:${key}`)) continue;
      // [fork] Skip malformed block and sign positions before restoring anything there.
      const coords = kind !== 'd' && typeof key === 'string' ? key.split(',').map(coord) : [];
      if (kind !== 'd' && (coords.length !== 3 || !coords.every(Number.isSafeInteger))) {
        skipped.push(`(${key})`);
        continue;
      }
      const now = kind === 'b' ? this.blocks.get(key) : kind === 's' ? this.signs[key] : this.custom[key];
      const inUse = kind === 'd' && !before && [...this.blocks.values()].some((v) => parseBlock(v).type === key);
      const gone = kind === 'b' && before && !this.isBlock(parseBlock(before).type); // its definition was undone
      if (owner(kind, key) !== target.seq || !same(now, after) || inUse || gone) { skipped.push(kind === 'd' ? key : `(${key})`); continue; }
      if (kind === 'b') {
        if (before) this.blocks.set(key, before); else this.blocks.delete(key);
        out.changes.push([...coords, before]); // [fork]
      } else {
        const map = kind === 's' ? this.signs : this.custom;
        if (before) map[key] = before; else delete map[key];
        out[kind === 's' ? 'signs' : 'custom'] = true;
      }
      items.push([kind, key, after, before]);
    }
    const list = `${skipped.slice(0, 8).join(' ')}${skipped.length > 8 ? ' …' : ''}`;
    out.text = `${t.undid(target.seq, items.length)}${skipped.length ? t.undoSkipped(skipped.length, list) : ''}`;
    if (items.length) {
      this.history.add({ by, text: out.text, items, undoOf: target.seq });
      this.log.push({ by, at: Date.now(), text: out.text });
      this.log = this.log.slice(-60);
      this.save();
      this.flush();
    }
    return out;
  }

  // Standing height at a column: on top of the highest block (ground is y=0). Doors don't
  // count, so a member standing in a doorway isn't lifted onto the door.
  topY(x, z) {
    for (let y = SIZE.y - 1; y >= 1; y--) {
      const v = this.blocks.get(key(x, y, z));
      if (v && parseBlock(v).type !== 'door') return y;
    }
    return 0;
  }

  // Register a member-made block. Returns its name, or throws with a message for the member.
  define(def, by) {
    const d = def && typeof def === 'object' ? def : {};
    const name = String(d.name ?? '').trim().toLowerCase();
    if (!CUSTOM_NAME.test(name)) throw new Error(tx().badName);
    if (PALETTE[name]) throw new Error(tx().builtIn(name));
    if (!this.custom[name] && Object.keys(this.custom).length >= MAX_CUSTOM) throw new Error(tx().customMax(MAX_CUSTOM));
    const colors = {};
    for (const [ch, c] of Object.entries(d.colors || {})) {
      if (ch.length !== 1 || ch === '.') continue;
      if (!/^#[0-9a-fA-F]{6}$/.test(String(c))) throw new Error(tx().badColor(c));
      colors[ch] = String(c).toLowerCase();
    }
    if (!Object.keys(colors).length || Object.keys(colors).length > 12) throw new Error(tx().colorCount);
    const rows = Array.isArray(d.pixels) ? d.pixels.map(String) : [];
    if (rows.length !== 8 || rows.some((r) => [...r].length !== 8)) throw new Error(tx().pixelRows);
    const clear = d.clear === true;
    for (const r of rows) for (const ch of r) {
      if (ch === '.' ? !clear : !colors[ch]) throw new Error(ch === '.' ? tx().dotNeedsClear : tx().pixelNoColor(ch));
    }
    const before = this.custom[name];
    this.custom[name] = { pixels: rows, colors, glow: d.glow === true, clear, by, at: Date.now() };
    this.note('d', name, before, this.custom[name]); // [fork]
    this.batch?.text.push(`+${name}`);
    this.save();
    return name;
  }
  isBlock(name) { return !!(PALETTE[name] || this.custom[name]); }
  blockNames() { return [...NAMES, ...Object.keys(this.custom)]; }

  view() {
    return {
      size: SIZE,
      palette: Object.fromEntries(NAMES.map((n) => [n, PALETTE[n][1]])),
      custom: this.custom,
      signs: this.signs,
      blocks: [...this.blocks].map(([k, t]) => [...k.split(',').map(Number), t]),
      avatars: this.avatarView(),
    };
  }
  avatarView() {
    return Object.fromEntries(Object.entries(this.avatars).map(([id, a]) => [id, { x: a.x, z: a.z, y: this.topY(a.x, a.z) + 1 }]));
  }

  // Apply one member's "build" list. Returns {changes: [[x,y,z,name|null]], notes: [..],
  // signs: number of signs placed/changed/removed}.
  apply(ops, by) {
    const changes = new Map();
    const notes = [];
    let budget = MAX_CHANGES;
    let signs = 0;
    const was = new Map(); // [fork] each touched cell before this build
    const untouched = new Set();
    const set = (x, y, z, t) => {
      if (!inside(x, y, z) || budget <= 0) return;
      const k = key(x, y, z);
      if (!t && this.signs[k]) { this.note('s', k, this.signs[k], null); delete this.signs[k]; signs++; } // clearing a cell takes its sign too
      const cur = this.blocks.get(k) ?? null;
      if (cur === t) { if (t) untouched.add(k); return; }
      if (t && !cur && this.blocks.size >= MAX_BLOCKS) return;
      if (t) this.blocks.set(k, t); else this.blocks.delete(k);
      if (!was.has(k)) was.set(k, cur);
      this.note('b', k, cur, t);
      changes.set(k, t);
      budget--;
    };
    // Block name plus the op's shape/facing, encoded as stored (see parseBlock).
    const blockOf = (v, op) => {
      const n = String(v ?? '').trim().toLowerCase();
      if (!this.isBlock(n)) throw new Error(tx().unknownBlock(v, this.blockNames().join(', ')));
      const facing = String(op.facing ?? '').trim().toLowerCase();
      if (n === 'door') {
        if (facing && !['x', 'z', ...FACINGS].includes(facing)) throw new Error(tx().doorFacing);
        const f = facing === 'n' || facing === 's' ? 'x' : facing === 'e' || facing === 'w' ? 'z' : facing;
        return f ? `door/${f}` : 'door';
      }
      const shape = String(op.shape ?? 'full').trim().toLowerCase();
      if (shape === 'full' || !shape) return n;
      if (!SHAPES.includes(shape)) throw new Error(tx().unknownShape(op.shape));
      if (shape === 'slab') return `${n}/slab`;
      if (facing && !FACINGS.includes(facing)) throw new Error(tx().stairFacing);
      return `${n}/stair/${facing || 'n'}`;
    };
    const point = (p, label) => {
      // [fork] Reject blanks and unsafe numbers; fractions still round, as before.
      const [x, y, z] = Array.isArray(p) ? p : [p?.x, p?.y, p?.z];
      const coords = [x, y, z].map((v) => Math.round(coord(v))); // [fork]
      if (!coords.every(Number.isSafeInteger)) throw new Error(tx().badPoint(label));
      return coords;
    };
    const box = (op) => {
      const a = point(op.from, 'from');
      const b = point(op.to, 'to');
      const lo = [0, 1, 2].map((i) => Math.min(a[i], b[i]));
      const hi = [0, 1, 2].map((i) => Math.max(a[i], b[i]));
      // [fork] Clip only the loop bounds; keep the original volume and hollow faces.
      const start = [0, 1, 0].map((min, i) => Math.max(min, lo[i]));
      const end = [SIZE.x, SIZE.y, SIZE.z].map((size, i) => Math.min(size - 1, hi[i]));
      if (start.some((v, i) => v > end[i])) throw new Error(tx().outside(...a));
      const vol = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
      if (vol > MAX_FILL) throw new Error(tx().boxMax(MAX_FILL, vol));
      return { lo, hi, start, end };
    };
    const all = Array.isArray(ops) ? ops : [ops];
    for (const op of all.slice(0, MAX_OPS)) {
      if (!op || typeof op !== 'object') continue;
      try {
        const kind = String(op.op || 'place');
        if (kind === 'sign') {
          const [x, y, z] = point(op.at ?? op, 'at');
          if (!inside(x, y, z)) throw new Error(tx().outside(x, y, z));
          const k = key(x, y, z);
          const text = [...String(op.text ?? '').replace(/\s+/g, ' ').trim()].slice(0, MAX_SIGN_CHARS).join('');
          if (!text) { if (this.signs[k]) { this.note('s', k, this.signs[k], null); delete this.signs[k]; signs++; } continue; }
          if (!this.signs[k] && Object.keys(this.signs).length >= MAX_SIGNS) throw new Error(tx().signMax(MAX_SIGNS));
          const facing = String(op.facing ?? 's').trim().toLowerCase();
          if (!FACINGS.includes(facing)) throw new Error(tx().signFacing);
          const hex = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(String(v ?? '')) ? String(v).toLowerCase() : d);
          const width = clamp(int(op.width ?? Math.ceil([...text].length / 2)), 1, 6); // ~2 Korean letters a cell
          const before = this.signs[k];
          this.signs[k] = { text, facing, width, bg: hex(op.bg, '#6b4a2a'), color: hex(op.color, '#fff4d6'), glow: op.glow === true, by };
          this.note('s', k, before, this.signs[k]);
          signs++;
          continue;
        }
        if (kind === 'place' || kind === 'remove' && !op.from) {
          const [x, y, z] = point(op.at ?? op, 'at');
          if (!inside(x, y, z)) throw new Error(tx().outsideRange(x, y, z, SIZE.x - 1, SIZE.y - 1));
          set(x, y, z, kind === 'remove' ? null : blockOf(op.block, op));
        } else if (kind === 'fill' || kind === 'hollow' || kind === 'remove') {
          const { lo, hi, start, end } = box(op); // [fork] Iterate only inside the world.
          const t = kind === 'remove' ? null : blockOf(op.block, op);
          for (let x = start[0]; x <= end[0]; x++) for (let y = start[1]; y <= end[1]; y++) for (let z = start[2]; z <= end[2]; z++) {
            const edge = x === lo[0] || x === hi[0] || y === lo[1] || y === hi[1] || z === lo[2] || z === hi[2];
            if (kind === 'hollow' && !edge) set(x, y, z, null);
            else set(x, y, z, t);
          }
        } else {
          throw new Error(tx().unknownOp(kind));
        }
      } catch (e) {
        notes.push(e.message);
      }
    }
    if (all.length > MAX_OPS) notes.unshift(tx().opsMax(MAX_OPS, all.length - MAX_OPS)); // [fork]
    if (budget <= 0) notes.push(tx().turnMax(MAX_CHANGES));
    if (!changes.size && !signs && untouched.size) notes.push(tx().unchanged(untouched.size)); // [fork]
    const out = [...changes].map(([k, t]) => [...k.split(',').map(Number), t]);
    if (out.length || signs) {
      const t = tx();
      // [fork] new / replaced / removed / already like that, so a wrong coordinate shows at once
      const n = { placed: 0, replaced: 0, removed: 0, unchanged: 0 };
      for (const [k, v] of changes) n[v === was.get(k) ? 'unchanged' : !v ? 'removed' : was.get(k) ? 'replaced' : 'placed']++;
      for (const k of untouched) if (!changes.has(k)) n.unchanged++;
      const parts = Object.entries(n).filter(([, c]) => c).map(([what, c]) => t[what](c));
      if (signs) parts.push(t.signs(signs));
      const text = `${parts.join(t.sep)}${out.length ? ` (${describeSpan(out)})` : ''}`;
      this.log.push({ by, at: Date.now(), text });
      this.batch?.text.push(text); // [fork]
      this.log = this.log.slice(-60);
      this.save();
    }
    return { changes: out, notes, signs };
  }

  move(id, to) {
    // [fork] Validate each component before rounding.
    const x = Math.round(coord(Array.isArray(to) ? to[0] : to?.x));
    const z = Math.round(coord(Array.isArray(to) ? to[1] : to?.z));
    if (Number.isNaN(x) || Number.isNaN(z)) return false;
    this.avatars[id] = { x: Math.max(0, Math.min(SIZE.x - 1, x)), z: Math.max(0, Math.min(SIZE.z - 1, z)) };
    this.save();
    return true;
  }

  // Short summary that goes into every turn.
  summary(selfId, nameOf) {
    const counts = {};
    let lo = null, hi = null;
    for (const [k, v] of this.blocks) {
      const t = parseBlock(v).type;
      counts[t] = (counts[t] || 0) + 1;
      const p = k.split(',').map(Number);
      lo = lo ? lo.map((v, i) => Math.min(v, p[i])) : p;
      hi = hi ? hi.map((v, i) => Math.max(v, p[i])) : p;
    }
    const t = tx();
    const pos = Object.entries(this.avatarView()).map(([id, a]) => `${nameOf(id)}${id === selfId ? t.me : ''} (${a.x},${a.z})`).join(', ');
    const lines = [`${t.size(SIZE.x - 1, SIZE.z - 1, SIZE.y - 1)}${t.blocks(this.blocks.size)}${this.blocks.size ? t.span(lo.join(','), hi.join(',')) : ''}`];
    if (this.blocks.size) lines.push(`${t.kinds}: ${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    const signList = Object.entries(this.signs);
    if (signList.length) lines.push(`${t.signList}: ${signList.slice(0, 12).map(([k, s]) => `"${s.text}" (${k}, ${s.facing})`).join(', ')}${signList.length > 12 ? t.more(signList.length - 12) : ''}`);
    const custom = Object.entries(this.custom);
    if (custom.length) lines.push(`${t.custom}: ${custom.map(([n, c]) => `${n}(${nameOf(c.by)}${c.glow ? t.glow : ''}${c.clear ? t.clear : ''})`).join(', ')}`);
    lines.push(`${t.positions}: ${pos}`);
    const recent = this.log.slice(-8).map((l) => `- ${nameOf(l.by)}: ${l.text}`);
    if (recent.length) lines.push(`${t.recent}:\n${recent.join('\n')}`);
    return lines.join('\n');
  }

  // Text map for world_look: {y} gives that layer, otherwise a top view (top block letter
  // plus height). Optional region x1,z1,x2,z2.
  look(req = {}) {
    const r = typeof req === 'object' && req ? req : {};
    // [fork] Only omitted bounds and layers may use the map defaults.
    for (const field of ['x1', 'x2', 'z1', 'z2', 'y']) {
      if (r[field] !== undefined && !Number.isFinite(coord(r[field]))) return tx().badPoint(field);
    }
    const x1 = clamp(int(r.x1 ?? 0), 0, SIZE.x - 1), x2 = clamp(int(r.x2 ?? SIZE.x - 1), 0, SIZE.x - 1);
    const z1 = clamp(int(r.z1 ?? 0), 0, SIZE.z - 1), z2 = clamp(int(r.z2 ?? SIZE.z - 1), 0, SIZE.z - 1);
    const [xa, xb] = [Math.min(x1, x2), Math.max(x1, x2)];
    const [za, zb] = [Math.min(z1, z2), Math.max(z1, z2)];
    const t = tx();
    const legend = t.legend(NAMES.map((n) => `${LETTER[n]}=${n}`).join(' '));
    const letterOf = (v) => LETTER[parseBlock(v).type] ?? '*';
    const header = (w) => `     x→ ${Array.from({ length: w }, (_, i) => String((xa + i) % 10)).join('')}`;
    const rows = [];
    if (Number.isFinite(int(r.y))) {
      const y = clamp(int(r.y), 1, SIZE.y - 1);
      rows.push(t.layer(y, xa, xb, za, zb), legend, header(xb - xa + 1));
      for (let z = za; z <= zb; z++) {
        let s = '';
        for (let x = xa; x <= xb; x++) { const t = this.blocks.get(key(x, y, z)); s += t ? letterOf(t) : '.'; }
        rows.push(`z${String(z).padStart(2, '0')}  ${s}`);
      }
      return rows.join('\n');
    }
    rows.push(t.top(xa, xb, za, zb), legend, header(xb - xa + 1));
    for (let z = za; z <= zb; z++) {
      let s = '', h = '';
      for (let x = xa; x <= xb; x++) {
        const y = this.topY(x, z);
        s += y ? letterOf(this.blocks.get(key(x, y, z))) : '.';
        h += y ? y.toString(32) : '.';
      }
      rows.push(`z${String(z).padStart(2, '0')}  ${s}   ${h}`);
    }
    return rows.join('\n');
  }
}

function describeSpan(changes) {
  const lo = [0, 1, 2].map((i) => Math.min(...changes.map((c) => c[i])));
  const hi = [0, 1, 2].map((i) => Math.max(...changes.map((c) => c[i])));
  return lo.join(',') === hi.join(',') ? `${lo.join(',')}` : `${lo.join(',')}~${hi.join(',')}`;
}
function clamp(v, a, b) { return Number.isNaN(v) ? a : Math.max(a, Math.min(b, v)); }
// [fork] Older worlds may omit collections. Check their contents before any are adopted.
function validWorld(w) {
  const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const string = (v) => typeof v === 'string';
  const position = (k) => {
    const parts = k.split(',');
    return parts.length === 3 && parts.every((n) => Number.isSafeInteger(coord(n)));
  };
  if (!record(w)) return false;
  const { blocks = {}, avatars = {}, log = [], custom = {}, signs = {} } = w;
  return record(blocks) && Object.entries(blocks).every(([k, v]) => position(k) && string(v))
    && record(avatars) && Object.values(avatars).every((a) => record(a) && Number.isFinite(a.x) && Number.isFinite(a.z))
    && Array.isArray(log) && log.every((l) => record(l) && string(l.text) && (l.by == null || string(l.by)))
    && record(custom) && Object.values(custom).every((c) => record(c) && Array.isArray(c.pixels) && c.pixels.every(string)
      && record(c.colors) && Object.values(c.colors).every(string) && (c.by == null || string(c.by)))
    && record(signs) && Object.entries(signs).every(([k, s]) => position(k) && record(s) && string(s.text)
      && (s.facing == null || string(s.facing)) && (s.width == null || Number.isFinite(s.width)));
}

// [fork] A world.json that can't be read is kept aside, not overwritten with an empty world.
function readWorld(f) {
  if (!fs.existsSync(f)) return {};
  const raw = fs.readFileSync(f, 'utf8'); // not allowed to read it: stop, the file itself may be fine
  try {
    const w = JSON.parse(raw);
    if (validWorld(w)) return w; // [fork]
  } catch { /* fall through */ }
  const aside = f.replace(/\.json$/, `.broken-${Date.now()}.json`);
  fs.renameSync(f, aside);
  console.error(`[world] ${f} is damaged; kept as ${aside}. Starting with an empty world.`);
  return {};
}
