#!/usr/bin/env node
// [fork] Cross-platform offline test runner for Node.js 22+ (macOS, Linux, Windows).
// Unsets API-key / NODE_OPTIONS env vars in JS (no POSIX `env -u`) and passes explicit
// file paths to `node --test` (Node 22 rejects bare directory arguments like `test/`).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const includeChecks = process.argv.includes('--checks');

function listFiles(dir, suffix) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  return fs.readdirSync(full)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => path.join(dir, f));
}

const files = [
  ...listFiles('test', '.test.mjs'),
  ...(includeChecks ? listFiles('checks', '.check.mjs') : []),
];

if (!files.length) {
  console.error('No test files found under test/*.test.mjs');
  process.exit(1);
}

const env = { ...process.env };
for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'NODE_OPTIONS']) delete env[key];

const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

if (r.error) {
  console.error(r.error);
  process.exit(1);
}
process.exit(r.status ?? 1);
