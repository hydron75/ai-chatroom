// [fork] Offline: a stand-in script plays the grok CLI and records the environment it was given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Adapters } from '../lib/agents.mjs';

// The stand-in is a shebang script, which Windows can't spawn directly.
test('Grok CLI: chat, photo and image calls leave out Claude and Cursor files', { skip: process.platform === 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const log = path.join(root, 'calls.jsonl');
  const bin = path.join(root, 'grok.cjs');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('GROK_')));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env, path: !!process.env.PATH }) + '\\n');
if (process.argv.includes('image_gen')) fs.writeFileSync('out.png', 'x');
console.log('ok');
`, { mode: 0o755 });
  const photo = path.join(root, 'p.png');
  fs.writeFileSync(photo, 'x');
  const a = new Adapters(root, { webSearch: true, bins: { claude: 'x', codex: 'x', grok: bin, agy: 'x' },
    agents: { claude: {}, gpt: {}, grok: { model: 'grok-4.7', seePhotos: true }, gemini: {} } });

  assert.equal((await a.chat('grok', 'brief', 'turn')).ok, true);
  assert.equal((await a.chat('grok', 'brief', 'turn', { images: [photo] })).ok, true);
  assert.equal((await a.image('grok', 'a cat')).ok, true);

  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 3);
  for (const c of calls) {
    for (const v of ['CLAUDE', 'CURSOR']) {
      for (const k of ['AGENTS', 'RULES', 'SKILLS', 'HOOKS', 'MCPS']) assert.equal(c.env[`GROK_${v}_${k}_ENABLED`], 'false', `${v} ${k}`);
    }
    assert.equal(c.path, true); // the rest of the environment is still passed on
  }
  const [chat, photoTurn, image] = calls;
  assert.equal(chat.env.GROK_WEB_FETCH, 'false');
  assert.equal(photoTurn.env.GROK_WEB_FETCH, 'false');
  assert.ok(!chat.args.includes('--disable-web-search'));
  assert.ok(photoTurn.args.includes('--disable-web-search'));
  assert.ok(image.args.includes('--disable-web-search'));
  assert.ok(chat.args[chat.args.indexOf('--disallowed-tools') + 1].split(',').includes('run_terminal_command'));
});
