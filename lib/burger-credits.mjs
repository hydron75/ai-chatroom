// [fork] Gemini usage card from AI Burger Clock's credit cache.
// With auth "api" + vertex, Gemini spends the GCP Vertex trial credit ("Welcome credit"), not a
// subscription quota, so `agy /usage` is skipped. AI Burger Clock (same Mac) already checks the
// Google billing console every hour and stores the result in its SQLite DB. This module only READS
// that cache (readOnly, no console request, no login). No external packages (node:sqlite).
//
// Cache row: AppMetadata.Key = 'ApiCreditCache.v1.GoogleAi', Value = JSON
//   { successfulAtUtc, reading: { buckets: [{ name, remainingAmount, grantedAmount, expiresAtUtc, currency }] } }
// Only the bucket whose name contains "welcome" (Vertex trial) is shown; the monthly
// Developer Program credits are not used by the room.

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { pick, getLang } from './i18n.mjs';

export const DEFAULT_BURGER_DB = path.join(os.homedir(), 'Library', 'Application Support', 'AIBurgerClock', 'burgerclock.db');
export const CACHE_KEY = 'ApiCreditCache.v1.GoogleAi';
export const STALE_MS = 3 * 3600 * 1000; // Burger Clock refreshes hourly; older than this = not trusted

const T = {
  ko: {
    label: 'Vertex 체험 크레딧',
    plan: (rem, granted, exp, at) => `${rem} / ${granted} 남음 · ${exp} 만료 · 버거클락 ${at} 확인`,
    noDb: '버거클락 DB를 찾지 못했습니다',
    noCache: '버거클락에 Google 크레딧 기록이 없습니다',
    noBucket: '버거클락 기록에 Vertex 체험 크레딧(Welcome credit)이 없습니다',
    stale: (h) => `버거클락 크레딧 값이 ${h}시간 전 것입니다(버거클락 Google 조회 확인 필요)`,
  },
  en: {
    label: 'Vertex trial credit',
    plan: (rem, granted, exp, at) => `${rem} / ${granted} left · expires ${exp} · Burger Clock checked ${at}`,
    noDb: 'AI Burger Clock database not found',
    noCache: 'No Google credit record in AI Burger Clock',
    noBucket: 'No Vertex trial credit (Welcome credit) in the AI Burger Clock record',
    stale: (h) => `AI Burger Clock credit value is ${h}h old (check its Google refresh)`,
  },
  ja: {
    label: 'Vertex 体験クレジット',
    plan: (rem, granted, exp, at) => `残り ${rem} / ${granted} · ${exp} 期限 · Burger Clock ${at} 確認`,
    noDb: 'AI Burger Clock のデータベースが見つかりません',
    noCache: 'AI Burger Clock に Google クレジットの記録がありません',
    noBucket: 'AI Burger Clock の記録に Vertex 体験クレジット(Welcome credit)がありません',
    stale: (h) => `AI Burger Clock のクレジット値が ${h} 時間前のものです(Google 照会を確認)`,
  },
};

// Reads the raw cache JSON (string) or null. Throws only for a missing/unreadable DB.
export async function readGoogleCacheValue(dbPath = DEFAULT_BURGER_DB) {
  return readCacheValue(dbPath, CACHE_KEY);
}

// [fork] Any AppMetadata row (ApiCreditCache.v1.Claude / .OpenAI are read by lib/api-usage.mjs).
export async function readCacheValue(dbPath, key) {
  const t = pick(T);
  if (!fs.existsSync(dbPath)) throw new Error(t.noDb);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT Value FROM AppMetadata WHERE Key = ?').get(key);
    return row ? String(row.Value) : null;
  } finally {
    db.close();
  }
}

// Dates and amounts follow the room language, not the process locale (Node defaults to en-US).
const LOCALES = { ko: 'ko-KR', en: 'en-US', ja: 'ja-JP' };
const loc = () => LOCALES[getLang()] || 'ko-KR';
const money = (n, cur) => {
  try { return new Intl.NumberFormat(loc(), { style: 'currency', currency: cur || 'KRW', maximumFractionDigits: 0 }).format(n); }
  catch { return `${Math.round(n)} ${cur || ''}`.trim(); }
};
export const day = (ms) => new Date(ms).toLocaleDateString(loc(), { year: 'numeric', month: 'numeric', day: 'numeric' });
export const hm = (ms) => new Date(ms).toLocaleTimeString(loc(), { hour: 'numeric', minute: '2-digit' });

// Turns the cache JSON into the usage-card shape {plan, windows, note}. Throws a readable error.
export function vertexTrialSnapshot(value, now = Date.now()) {
  const t = pick(T);
  if (!value) throw new Error(t.noCache);
  const c = JSON.parse(value);
  const buckets = c?.reading?.buckets || [];
  const b = buckets.find((x) => /welcome/i.test(x?.name || ''));
  if (!b) throw new Error(t.noBucket);
  const checked = Date.parse(c.successfulAtUtc);
  if (!Number.isFinite(checked)) throw new Error(t.noCache);
  if (now - checked > STALE_MS) throw new Error(t.stale(Math.floor((now - checked) / 3600000)));
  const remaining = Number(b.remainingAmount);
  const granted = Number(b.grantedAmount);
  if (!Number.isFinite(remaining) || !(granted > 0)) throw new Error(t.noBucket);
  const usedPct = Math.round(Math.min(100, Math.max(0, (1 - remaining / granted) * 100)) * 10) / 10;
  const expires = Date.parse(b.expiresAtUtc);
  const cur = b.currency || c.reading.currency;
  return {
    plan: t.plan(money(remaining, cur), money(granted, cur), Number.isFinite(expires) ? day(expires) : '-', hm(checked)),
    // No resetsAt: a credit expires, it does not reset (the card would say "resets").
    windows: [{ id: 'credit', label: t.label, usedPct, resetsAt: null }],
    note: null,
  };
}

export async function readVertexTrial(dbPath = DEFAULT_BURGER_DB, now = Date.now()) {
  return vertexTrialSnapshot(await readGoogleCacheValue(dbPath), now);
}
