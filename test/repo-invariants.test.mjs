// [fork] Automated checks for repository-wide invariants (i18n parity, secret ignores, agent test entrypoint).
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
