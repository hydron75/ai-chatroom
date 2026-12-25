// [fork] Automated checks for repository-wide invariants (i18n parity, secret ignores, agent test entrypoint, memo hygiene, imageGen access, README settings keys).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import koPrompt from '../lib/prompts/ko.mjs';
import enPrompt from '../lib/prompts/en.mjs';
import jaPrompt from '../lib/prompts/ja.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadPublicI18nDict() {
  const src = read('public/i18n.js');
  const withoutExports = src
    .replace(/const pageLang[\s\S]*?const s =/, 'const s =')
    .replace(/\bexport\s+/g, '');
  return new Function(`${withoutExports}; return DICT;`)();
}

function diffKeys(baseKeys, otherKeys) {
  const base = new Set(baseKeys);
  const other = new Set(otherKeys);
  return {
    missing: baseKeys.filter((k) => !other.has(k)),
    extra: otherKeys.filter((k) => !base.has(k)),
  };
}

test('public/i18n.js has identical key sets across ko, en, and ja', () => {
  const dict = loadPublicI18nDict();
  const koKeys = Object.keys(dict.ko).sort();
  for (const lang of ['en', 'ja']) {
    const otherKeys = Object.keys(dict[lang]).sort();
    const { missing, extra } = diffKeys(koKeys, otherKeys);
    assert.deepEqual(
      { missing, extra },
      { missing: [], extra: [] },
      `public/i18n.js "${lang}" keys drifted from "ko"; update ko, en, and ja together`,
    );
  }
});

test('all static UI i18n keys in public/{index.html,world.html,app.js} exist in public/i18n.js', () => {
  const known = new Set(Object.keys(loadPublicI18nDict().ko));
  const missing = [];

  for (const rel of ['public/index.html', 'public/world.html']) {
    const html = read(rel);
    for (const m of html.matchAll(/data-i18n(?:-(?:title|aria|placeholder))?="([^"]+)"/g)) {
      if (!known.has(m[1])) missing.push(`${rel}: ${m[1]}`);
    }
  }

  for (const rel of ['public/app.js', 'public/world.html']) {
    const src = read(rel);
    for (const m of src.matchAll(/\bt\(\s*['"]([a-z0-9_.]+)['"]\s*[,)]/g)) {
      if (!known.has(m[1])) missing.push(`${rel}: ${m[1]}`);
    }
  }

  assert.deepEqual(
    missing,
    [],
    'Unknown UI i18n keys referenced; add them to ko, en, and ja in public/i18n.js',
  );
});

test('lib/prompts/{ko,en,ja}.mjs have identical top-level and nested keys', () => {
  const packs = { ko: koPrompt, en: enPrompt, ja: jaPrompt };
  const checkLevel = (label, koObj, otherObj, lang) => {
    const { missing, extra } = diffKeys(Object.keys(koObj).sort(), Object.keys(otherObj).sort());
    assert.deepEqual(
      { missing, extra },
      { missing: [], extra: [] },
      `lib/prompts/${lang}.mjs (${label}) drifted from ko.mjs; update ko, en, and ja prompt packs together`,
    );
  };

  for (const lang of ['en', 'ja']) {
    checkLevel('top-level', packs.ko, packs[lang], lang);
    for (const key of Object.keys(packs.ko)) {
      if (packs.ko[key] && typeof packs.ko[key] === 'object' && !Array.isArray(packs.ko[key])) {
        checkLevel(key, packs.ko[key], packs[lang][key] || {}, lang);
      }
    }
  }
});

test('.gitignore protects local state and secret files', () => {
  const lines = new Set(read('.gitignore').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
  for (const required of ['.env', 'config.json', 'data/', 'workspace/', 'assets/sheets/', '*.log']) {
    assert.equal(lines.has(required), true, `.gitignore must keep "${required}" ignored to avoid committing secrets or local room data`);
  }
});

test('AGENTS.md and CLAUDE.md both document the cross-platform test command', () => {
  for (const rel of ['AGENTS.md', 'CLAUDE.md']) {
    const text = read(rel);
    assert.match(
      text,
      /node scripts\/run-tests\.mjs/,
      `${rel} must document "node scripts/run-tests.mjs" so both Claude Code and Codex run the same Node 22+ cross-platform suite`,
    );
  }
});

// History belongs in git log and PRs, not in the agent memo files: hashes, PR/issue
// numbers and test counts go stale on the next commit and pile up over time.
test('AGENTS.md and CLAUDE.md carry no commit hashes, PR numbers or item counts', () => {
  const found = [];
  for (const rel of ['AGENTS.md', 'CLAUDE.md']) {
    const text = read(rel);
    for (const m of text.matchAll(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g)) found.push(`${rel}: commit hash "${m[0]}"`);
    for (const m of text.matchAll(/\d+건/g)) found.push(`${rel}: count "${m[0]}"`);
    const prose = text
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\n]*`/g, '')
      .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, '')
      .replace(/https?:\/\/\S+/g, '');
    for (const m of prose.matchAll(/(?<![\w&])#\d+\b/g)) found.push(`${rel}: number "${m[0]}"`);
  }
  assert.deepEqual(found, [], 'Keep history (commit hashes, #numbers, counts) in git log/PRs, not in AGENTS.md or CLAUDE.md');
});

test('CLAUDE.md stays at or under 8,000 bytes', () => {
  const size = fs.statSync(path.join(ROOT, 'CLAUDE.md')).size;
  assert.ok(size <= 8000, `CLAUDE.md is ${size} bytes; move detail to docs/ instead of growing the memo`);
});

test('image generation switches are read only through canGenerateImage', () => {
  const files = ['server.mjs', ...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => `lib/${f}`)];
  const found = [];
  for (const rel of files) {
    let src = read(rel);
    if (rel === 'lib/members.mjs') src = src.replace(/export function canGenerateImage\([\s\S]*?\n}/, '');
    for (const m of src.matchAll(/\bcfg\??\.(?:agents(?:\??\.\w+|(?:\?\.)?\[[^\]]+\])\??\.)?imageGen\b/g)) found.push(`${rel}: ${m[0]}`);
  }
  assert.deepEqual(found, [], 'Use canGenerateImage(id, cfg) instead of reading cfg.imageGen / cfg.agents.*.imageGen directly');
});

test('README settings tables (ko, en, ja) list every DEFAULT_CFG key and cfg.burgerClockDb', () => {
  const server = read('server.mjs');
  const block = server.match(/^const DEFAULT_CFG = \{\n([\s\S]*?)^\};/m);
  assert.ok(block, 'DEFAULT_CFG not found in server.mjs');
  const keys = [...block[1].matchAll(/^ {2}([A-Za-z_]\w*):/gm)].map((m) => m[1]);
  assert.ok(keys.length >= 10, `too few DEFAULT_CFG keys parsed: ${keys}`);
  assert.match(server, /cfg\.burgerClockDb\b/, 'server.mjs no longer reads cfg.burgerClockDb; update this test');
  keys.push('burgerClockDb');

  for (const rel of ['README.md', 'README.en.md', 'README.ja.md']) {
    const documented = new Set();
    for (const line of read(rel).split('\n')) {
      if (!line.startsWith('| `')) continue;
      const firstCell = line.split('|')[1];
      for (const m of firstCell.matchAll(/`([A-Za-z_]\w*)/g)) documented.add(m[1]);
    }
    const missing = keys.filter((k) => !documented.has(k));
    assert.deepEqual(missing, [], `${rel} settings table is missing: ${missing.join(', ')}`);
    // Claude and ChatGPT on auth "api" read the same DB, not only Gemini on Vertex.
    const row = read(rel).split('\n').find((line) => line.startsWith('| `burgerClockDb`'));
    for (const who of ['Claude', 'ChatGPT']) assert.ok(row.includes(who), `${rel} burgerClockDb row does not mention ${who}`);
  }
});
