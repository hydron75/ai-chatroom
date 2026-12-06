// [fork] Single-source-of-truth tests for image generation gating (canGenerateImage).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setLang, LANGS } from '../lib/i18n.mjs';
import * as members from '../lib/members.mjs';
import { buildBrief } from '../lib/prompt.mjs';

const baseCfg = (overrides = {}) => ({
  roomName: 'Test Room',
  userName: 'Host',
  imageGen: true,
  imageCooldownSec: 240,
  webSearch: false,
  dev: { requireApproval: true },
  agents: {
    claude: { model: 'sonnet' },
    gpt: { model: 'gpt-6-sol' },
    grok: { model: 'grok-4.7' },
    gemini: { model: 'gemini-4-hydrogen' },
  },
  ...overrides,
});

test('canGenerateImage combines member capability, room imageGen, and per-member override', () => {
  assert.equal(typeof members.canGenerateImage, 'function', 'export canGenerateImage(id, cfg) from lib/members.mjs');
  const { canGenerateImage } = members;

  assert.equal(canGenerateImage('claude', baseCfg({ agents: { claude: { imageGen: true } } })), false);
  assert.equal(canGenerateImage('unknown', baseCfg()), false);
  assert.equal(canGenerateImage('gpt', baseCfg()), true);
  assert.equal(canGenerateImage('gemini', baseCfg()), true);

  // Room-level off disables every member.
  const roomOff = baseCfg({ imageGen: false });
  for (const id of members.AI_IDS) assert.equal(canGenerateImage(id, roomOff), false, id);

  // Per-member off disables only that member.
  const geminiOff = baseCfg({ agents: { ...baseCfg().agents, gemini: { model: 'gemini-4-hydrogen', imageGen: false } } });
  assert.equal(canGenerateImage('gemini', geminiOff), false);
  assert.equal(canGenerateImage('gpt', geminiOff), true);
  assert.equal(canGenerateImage('grok', geminiOff), true);
});

test('buildBrief honors room-level imageGen: false and per-member agents.<id>.imageGen: false in all languages', () => {
  for (const lang of LANGS) {
    setLang(lang);
    const enabled = buildBrief('gpt', baseCfg());
    assert.match(enabled, /"image":/, `${lang}: gpt should see "image" schema when enabled`);

    const roomOff = buildBrief('gpt', baseCfg({ imageGen: false }));
    assert.doesNotMatch(roomOff, /"image":/, `${lang}: room-level imageGen=false must remove "image" schema from brief`);

    const memberOff = buildBrief('gemini', baseCfg({ agents: { ...baseCfg().agents, gemini: { model: 'gemini-4-hydrogen', imageGen: false } } }));
    assert.doesNotMatch(memberOff, /"image":/, `${lang}: agents.gemini.imageGen=false must remove "image" schema from brief`);

    const claude = buildBrief('claude', baseCfg());
    assert.doesNotMatch(claude, /"image":/, `${lang}: claude has no imageGen`);
  }
  setLang('ko');
});

test('server.mjs and lib/prompt.mjs use canGenerateImage() instead of inline .imageGen checks', () => {
  for (const rel of ['../server.mjs', '../lib/prompt.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(
      src,
      /\b(?:MEMBERS\[[^\]]+\]|me)\.imageGen\b/,
      `${rel} must use canGenerateImage(id, cfg) from lib/members.mjs instead of reading .imageGen inline`,
    );
    assert.match(
      src,
      /\bcanGenerateImage\(/,
      `${rel} must call canGenerateImage(id, cfg) from lib/members.mjs`,
    );
  }
});
