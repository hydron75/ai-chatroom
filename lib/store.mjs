// Persistence: chat log (append-only JSONL), room settings, private notes and the
// shared workspace folder the AIs can read and write.

import fs from 'node:fs';
import path from 'node:path';
import { pick } from './i18n.mjs';

const TEXT_EXT = new Set(['.md', '.txt', '.json', '.csv', '.svg', '.html', '.htm', '.css', '.js', '.mjs', '.ts', '.py', '.yaml', '.yml', '.xml', '.tsv']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const PDF_EXT = '.pdf'; // [fork] read-only for the members
const OFFICE_EXT = new Set(['.docx', '.xlsx', '.pptx']); // [fork] same
export const MAX_FILE_BYTES = 60 * 1024;
const MAX_FILES = 300;
const MAX_NOTE_CHARS = 4000;
let warnedLogFailure = false; // [fork] Warn once across all Store instances.

// Errors from workspace operations; the AI members read them in the room.
const T = {
  ko: {
    emptyPath: '빈 경로',
    outside: '작업공간 밖 경로',
    tooDeep: '폴더가 너무 깊음',
    badChars: '경로에 쓸 수 없는 문자',
    badExt: (ext) => `허용 안 되는 확장자 ${ext || '(없음)'}`,
    fileMissing: (rel) => `없는 파일 ${rel}`,
    imageWrite: '이미지 파일은 직접 못 씀',
    docWrite: 'PDF·오피스 문서는 읽기만 할 수 있음',
    fileLimit: '파일 개수 한도',
    findMissing: (rel) => `${rel}에서 바꿀 부분을 못 찾음`,
    unknownOp: (op) => `모르는 작업 ${op}`,
    tooBig: (rel) => `${rel} 너무 큼(60KB 초과)`,
    logWriteFailed: '[store] 진단 로그를 기록하지 못했습니다.', // [fork]
  },
  en: {
    emptyPath: 'Empty path',
    outside: 'Path is outside the Workspace',
    tooDeep: 'Folders nested too deep',
    badChars: 'Path has characters that are not allowed',
    badExt: (ext) => `Extension not allowed: ${ext || '(none)'}`,
    fileMissing: (rel) => `No such file ${rel}`,
    imageWrite: "Image files can't be written directly",
    docWrite: 'PDFs and Office files are read-only',
    fileLimit: 'File limit reached',
    findMissing: (rel) => `Couldn't find the part to replace in ${rel}`,
    unknownOp: (op) => `Unknown op ${op}`,
    tooBig: (rel) => `${rel} is too big (over 60KB)`,
    logWriteFailed: '[store] Failed to write diagnostic log.', // [fork]
  },
  ja: {
    emptyPath: '空のパス',
    outside: 'ワークスペースの外のパス',
    tooDeep: 'フォルダが深すぎる',
    badChars: 'パスに使えない文字がある',
    badExt: (ext) => `使えない拡張子 ${ext || '(なし)'}`,
    fileMissing: (rel) => `ファイル ${rel} がない`,
    imageWrite: '画像ファイルは直接書けない',
    docWrite: 'PDFとOfficeファイルは読み取り専用',
    fileLimit: 'ファイル数の上限',
    findMissing: (rel) => `${rel} の中に置き換える部分が見つからない`,
    unknownOp: (op) => `知らない操作 ${op}`,
    tooBig: (rel) => `${rel} が大きすぎる(60KB超え)`,
    logWriteFailed: '[store] 診断ログを書き込めませんでした。', // [fork]
  },
};
const tx = () => pick(T);

// [fork] Reactions and descriptions refer to an earlier message and have no ID of their own.
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isId = (v) => Number.isSafeInteger(v) && v > 0;
const nonempty = (v) => typeof v === 'string' && v.length > 0;
function validMessageRecord(r) {
  if (!isRecord(r)) return false;
  if (r.kind === 'react') {
    return isId(r.target) && nonempty(r.by) && nonempty(r.emoji) && !Object.hasOwn(Object.prototype, r.emoji);
  }
  if (r.kind === 'desc') return isId(r.target) && nonempty(r.text);
  if (!isId(r.id) || !Number.isFinite(r.ts) || !nonempty(r.from)) return false;
  if (r.attach != null && (!isRecord(r.attach) || !nonempty(r.attach.path))) return false;
  if (r.text == null ? !r.attach : typeof r.text !== 'string') return false;
  return r.reactions == null || (isRecord(r.reactions) &&
    Object.values(r.reactions).every((list) => Array.isArray(list) && list.every(nonempty)));
}

export class Store {
  constructor(root) {
    this.root = root;
    this.dataDir = path.join(root, 'data');
    this.notesDir = path.join(this.dataDir, 'notes');
    this.logDir = path.join(this.dataDir, 'logs');
    this.wsDir = path.join(root, 'workspace');
    for (const d of [this.dataDir, this.notesDir, this.logDir, this.wsDir]) fs.mkdirSync(d, { recursive: true });

    this.msgFile = path.join(this.dataDir, 'messages.jsonl');
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.metaFile = path.join(this.dataDir, 'workspace-meta.json');

    this.messages = [];
    this.byId = new Map();
    this.nextId = 1;
    this.loadMessages();
    this.state = readState(this.stateFile); // [fork] K116
    // [fork] Keep valid seen-only files. A missing file after quarantine is still a recovery.
    this.recoverRoom = Object.hasOwn(this.state, 'room')
      ? !isRecord(this.state.room) || !isRecord(this.state.room.enabled)
      : !fs.existsSync(this.stateFile) && fs.readdirSync(this.dataDir).some((name) => name.startsWith('state.json.corrupt-'));
    for (const key of ['room', 'seen']) if (!isRecord(this.state[key])) delete this.state[key]; // [fork] damaged parts start over
    this.meta = readState(this.metaFile); // [fork] preserve damaged metadata like state.json
  }

  // ---------- messages ----------
  loadMessages() {
    if (!fs.existsSync(this.msgFile)) return;
    const lines = fs.readFileSync(this.msgFile, 'utf8').split('\n');
    let skipped = 0; // [fork] Count damaged records without changing the log.
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { skipped++; continue; } // [fork]
      if (!validMessageRecord(rec)) { skipped++; continue; }
      if (rec.kind === 'react') { this.applyReaction(rec.target, rec.by, rec.emoji, false); continue; }
      if (rec.kind === 'desc') { this.setAttachDesc(rec.target, rec.text, false); continue; }
      if (rec.id < this.nextId) { skipped++; continue; } // [fork] IDs only grow; after() relies on it
      rec.reactions ??= {};
      this.messages.push(rec);
      this.byId.set(rec.id, rec);
      this.nextId = Math.max(this.nextId, rec.id + 1);
    }
    if (skipped) console.warn(`[store] skipped ${skipped} invalid lines in messages.jsonl`); // [fork]
  }

  addMessage(m) {
    const msg = { id: this.nextId++, ts: Date.now(), reactions: {}, ...m };
    this.messages.push(msg);
    this.byId.set(msg.id, msg);
    fs.appendFileSync(this.msgFile, JSON.stringify(msg) + '\n');
    return msg;
  }

  // Toggle-free: an emoji reaction is added once per (member, emoji).
  applyReaction(targetId, by, emoji, persist = true) {
    const msg = this.byId.get(targetId);
    if (!msg || !emoji) return null;
    const list = (msg.reactions[emoji] ??= []);
    if (list.includes(by)) return null;
    list.push(by);
    if (persist) fs.appendFileSync(this.msgFile, JSON.stringify({ kind: 'react', target: targetId, by, emoji, ts: Date.now() }) + '\n');
    return msg;
  }

  // Text description of an uploaded photo, for the members whose CLI cannot take images.
  setAttachDesc(targetId, text, persist = true) {
    const msg = this.byId.get(targetId);
    if (!msg?.attach || !text) return null;
    msg.attach.desc = String(text);
    if (persist) fs.appendFileSync(this.msgFile, JSON.stringify({ kind: 'desc', target: targetId, text: msg.attach.desc, ts: Date.now() }) + '\n');
    return msg;
  }

  get lastId() { return this.nextId - 1; }
  lastMessage() { return this.messages[this.messages.length - 1]; }
  after(id) {
    // messages are in id order; walk backwards for speed
    const out = [];
    for (let i = this.messages.length - 1; i >= 0 && this.messages[i].id > id; i--) out.push(this.messages[i]);
    return out.reverse();
  }
  recent(n) { return this.messages.slice(-n); }

  // ---------- room state ----------
  saveState() { // [fork] K116: a crash or full disk never leaves half a state.json
    writeJson(`${this.stateFile}.tmp`, this.state);
    fs.renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  // ---------- notes (private per AI) ----------
  readNote(id) {
    const f = path.join(this.notesDir, `${id}.md`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  }
  writeNote(id, text) {
    let t = String(text ?? '');
    if (t.length > MAX_NOTE_CHARS) t = t.slice(-MAX_NOTE_CHARS).replace(/^[\uDC00-\uDFFF]/, ''); // [fork] split pair
    fs.writeFileSync(path.join(this.notesDir, `${id}.md`), t);
    return t;
  }
  appendNote(id, line) {
    const cur = this.readNote(id);
    return this.writeNote(id, (cur ? cur.replace(/\s*$/, '\n') : '') + String(line).trim() + '\n');
  }

  // ---------- workspace ----------
  // Returns a safe relative path (forward slashes) or throws.
  safeRel(p) {
    let rel = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (!rel) throw new Error(tx().emptyPath);
    rel = path.posix.normalize(rel);
    if (rel.startsWith('..') || path.posix.isAbsolute(rel) || rel.includes('\0')) throw new Error(tx().outside);
    if (rel.split('/').length > 4) throw new Error(tx().tooDeep);
    if (!/^[\p{L}\p{N} _.\-()/]+$/u.test(rel)) throw new Error(tx().badChars);
    const ext = path.posix.extname(rel).toLowerCase();
    if (!TEXT_EXT.has(ext) && !IMAGE_EXT.has(ext) && ext !== PDF_EXT && !OFFICE_EXT.has(ext)) throw new Error(tx().badExt(ext));
    return rel;
  }
  abs(rel) { return path.join(this.wsDir, ...rel.split('/')); }
  isImage(rel) { return IMAGE_EXT.has(path.posix.extname(rel).toLowerCase()); }

  isPdf(rel) { return path.posix.extname(rel).toLowerCase() === PDF_EXT; }
  isDoc(rel) { return this.isPdf(rel) || OFFICE_EXT.has(path.posix.extname(rel).toLowerCase()); }

  listFiles() {
    const out = [];
    const walk = (dir, prefix) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
        else {
          const st = fs.statSync(path.join(dir, ent.name));
          const m = isRecord(this.meta[rel]) ? this.meta[rel] : {}; // [fork]
          out.push({ path: rel, size: st.size, mtime: st.mtimeMs, by: m.by || null, createdBy: m.createdBy || m.by || null });
        }
      }
    };
    walk(this.wsDir, '');
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  readFile(p) {
    const rel = this.safeRel(p);
    const f = this.abs(rel);
    if (!fs.existsSync(f)) throw new Error(tx().fileMissing(rel));
    if (this.isImage(rel)) return { rel, image: true, size: fs.statSync(f).size };
    if (this.isPdf(rel)) return { rel, pdf: true, size: fs.statSync(f).size };
    if (this.isDoc(rel)) return { rel, office: true, size: fs.statSync(f).size };
    return { rel, text: fs.readFileSync(f, 'utf8') };
  }

  // op: {op: write|append|edit|delete, path, content, find, replace}
  applyFileOp(op, by) {
    const rel = this.safeRel(op.path);
    if (this.isDoc(rel)) throw new Error(tx().docWrite);
    if (this.isImage(rel) && op.op !== 'delete') throw new Error(tx().imageWrite);
    const f = this.abs(rel);
    const exists = fs.existsSync(f);
    let text;
    switch (op.op) {
      case 'write':
        if (!exists && this.listFiles().length >= MAX_FILES) throw new Error(tx().fileLimit);
        text = String(op.content ?? '');
        break;
      case 'append': {
        if (!exists && this.listFiles().length >= MAX_FILES) throw new Error(tx().fileLimit); // [fork]
        const cur = exists ? fs.readFileSync(f, 'utf8') : '';
        const add = String(op.content ?? '');
        // Models often omit the leading newline when appending a line.
        const glue = cur && !cur.endsWith('\n') && !add.startsWith('\n') ? '\n' : '';
        text = cur + glue + add;
        break;
      }
      case 'edit': {
        if (!exists) throw new Error(tx().fileMissing(rel));
        const cur = fs.readFileSync(f, 'utf8');
        const find = String(op.find ?? '');
        if (!find || !cur.includes(find)) throw new Error(tx().findMissing(rel));
        text = cur.replace(find, String(op.replace ?? ''));
        break;
      }
      case 'delete':
        if (!exists) throw new Error(tx().fileMissing(rel));
        fs.rmSync(f);
        delete this.meta[rel];
        this.saveMeta(); // [fork] K044
        return { rel, op: 'delete' };
      default:
        throw new Error(tx().unknownOp(op.op));
    }
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error(tx().tooBig(rel));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    this.touchMeta(rel, by, !exists);
    return { rel, op: exists ? op.op : 'create', size: Buffer.byteLength(text) };
  }

  // Register a binary file (generated image) that was copied into the workspace.
  touchMeta(rel, by, created) {
    if (!isRecord(this.meta[rel])) this.meta[rel] = {}; // [fork] repair only this entry
    const m = this.meta[rel];
    if (created || !m.createdBy) m.createdBy = by;
    m.by = by;
    m.at = Date.now();
    this.saveMeta(); // [fork] K044
  }

  // [fork] K044: the file operation already succeeded. Keep the changes for the next save.
  saveMeta() {
    try { // [fork] like saveState(): a cut-off write must not lose every author
      writeJson(`${this.metaFile}.tmp`, this.meta);
      fs.renameSync(`${this.metaFile}.tmp`, this.metaFile);
    }
    catch (e) { console.warn(`[store] could not save workspace metadata: ${e.message}`); }
  }

  log(id, text) {
    // [fork] Diagnostics must never interrupt turn error handling.
    try {
      const line = `[${new Date().toISOString()}] ${text}\n`;
      fs.appendFileSync(path.join(this.logDir, `${id}.log`), line);
    } catch {
      if (warnedLogFailure) return;
      warnedLogFailure = true;
      try { console.warn(tx().logWriteFailed); } catch {}
    }
  }
}

// [fork] K116: an unreadable file must not be taken for a new room and saved over.
function readState(f) {
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  // [fork] Preserve invalid state before a later save can overwrite it.
  let state;
  try { state = JSON.parse(raw); } catch {}
  if (isRecord(state)) return state;

  // [fork] Reserve the name exclusively so same-time backups cannot replace each other.
  const base = `${f}.corrupt-${Date.now()}`;
  let backup = base;
  for (let i = 1; ; i++) {
    try { fs.writeFileSync(backup, '', { flag: 'wx' }); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    backup = `${base}-${i}`;
  }
  try { fs.renameSync(f, backup); }
  catch (e) {
    try { fs.unlinkSync(backup); } catch {}
    throw e;
  }
  console.warn(`[store] invalid ${path.basename(f)} moved to ${backup}`); // [fork]
  return {};
}
function writeJson(f, v) {
  fs.writeFileSync(f, JSON.stringify(v, null, 2));
}
