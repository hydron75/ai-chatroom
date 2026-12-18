// [fork] Usage cards for members on auth "api" (lib/provider-api.mjs). Their subscription
// quotas (`claude /usage`, codex rate limits) say nothing about API spending, so:
//   Claude, ChatGPT  API credit balance from AI Burger Clock's cache (same Mac, read-only,
//                    AppMetadata ApiCreditCache.v1.Claude / .OpenAI; see lib/burger-credits.mjs)
//   Grok             AI Burger Clock has no xAI credit page, so the room keeps its own tally of
//                    what xAI reported each call cost (usage.cost_in_usd_ticks) in data/api-spend.jsonl.
//                    The bar is the Grok subscription's weekly pool (grok CLI billing query): paid
//                    plans include API access, so API calls are expected to draw from it too.
// No console request and no API key used here.

import fs from 'node:fs';
import path from 'node:path';
import { pick, getLang } from './i18n.mjs';
import { readCacheValue, DEFAULT_BURGER_DB, STALE_MS, day, hm } from './burger-credits.mjs';

export const BURGER_PROVIDERS = { claude: 'Claude', gpt: 'OpenAI' };

const T = {
  ko: {
    label: 'API 크레딧',
    plan: (rem, exp, at) => `${rem} 남음${exp ? ` · ${exp} 가장 먼저 만료` : ''} · 버거클락 ${at} 확인`,
    noCache: (p) => `버거클락에 ${p} API 크레딧 기록이 없습니다(버거클락에서 로그인·조회 필요)`,
    bad: (p) => `버거클락의 ${p} API 크레딧 기록을 읽지 못했습니다`,
    stale: (p, h) => `버거클락 ${p} 크레딧 값이 ${h}시간 전 것입니다(버거클락 조회 확인 필요)`,
    spend: (today, month) => `이 방 xAI API 지출: 오늘 ${today} · 30일 ${month}`,
    noSpend: '이 방 xAI API 지출 기록이 아직 없습니다',
    noWeekly: '주간 한도 조회 실패',
  },
  en: {
    label: 'API credit',
    plan: (rem, exp, at) => `${rem} left${exp ? ` · first expiry ${exp}` : ''} · Burger Clock checked ${at}`,
    noCache: (p) => `No ${p} API credit record in AI Burger Clock (sign in and refresh it there)`,
    bad: (p) => `Could not read the ${p} API credit record from AI Burger Clock`,
    stale: (p, h) => `AI Burger Clock ${p} credit value is ${h}h old (check its refresh)`,
    spend: (today, month) => `This room's xAI API spend: today ${today} · 30 days ${month}`,
    noSpend: 'No xAI API spend recorded in this room yet',
    noWeekly: 'weekly limit check failed',
  },
  ja: {
    label: 'API クレジット',
    plan: (rem, exp, at) => `残り ${rem}${exp ? ` · 最初の期限 ${exp}` : ''} · Burger Clock ${at} 確認`,
    noCache: (p) => `AI Burger Clock に ${p} API クレジットの記録がありません(Burger Clock でログイン・照会が必要)`,
    bad: (p) => `AI Burger Clock の ${p} API クレジット記録を読めませんでした`,
    stale: (p, h) => `AI Burger Clock の ${p} クレジット値が ${h} 時間前のものです(照会を確認)`,
    spend: (today, month) => `この部屋の xAI API 支出: 今日 ${today} · 30日 ${month}`,
    noSpend: 'この部屋の xAI API 支出記録はまだありません',
    noWeekly: '週間上限の照会に失敗',
  },
};

const LOCALES = { ko: 'ko-KR', en: 'en-US', ja: 'ja-JP' };
const usd = (n, cur = 'USD') => {
  try { return new Intl.NumberFormat(LOCALES[getLang()] || 'ko-KR', { style: 'currency', currency: cur, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n); }
  catch { return `${Number(n).toFixed(2)} ${cur}`; }
};

// Cache JSON -> usage card {plan, windows, note}. One bar only when every bucket with money says how
// much it started with; purchased credit often has no granted amount, so the card then
// shows the balance line alone.
export function apiCreditSnapshot(provider, value, now = Date.now()) {
  const t = pick(T);
  if (!value) throw new Error(t.noCache(provider));
  let c;
  try { c = JSON.parse(value); } catch { throw new Error(t.bad(provider)); }
  const r = c?.reading;
  const checked = Date.parse(c?.successfulAtUtc);
  const buckets = Array.isArray(r?.buckets) ? r.buckets : [];
  const total = Number(r?.totalAvailable ?? buckets.reduce((s, b) => s + Number(b?.remainingAmount || 0), 0));
  if (!r || !Number.isFinite(checked) || !Number.isFinite(total)) throw new Error(t.bad(provider));
  if (now - checked > STALE_MS) throw new Error(t.stale(provider, Math.floor((now - checked) / 3600000)));
  const soonest = Date.parse(r.soonestExpiryUtc);
  const windows = [];
  // An empty bucket with no granted amount (a purchase never made or used up) says nothing: skip it.
  const granted = buckets.filter((b) => Number(b?.remainingAmount) || b?.grantedAmount).map((b) => Number(b?.grantedAmount));
  if (granted.length && granted.every((g) => g > 0)) {
    const sumGranted = granted.reduce((a, b) => a + b, 0);
    const usedPct = Math.round(Math.min(100, Math.max(0, (1 - total / sumGranted) * 100)) * 10) / 10;
    windows.push({ id: 'credit', label: t.label, usedPct, resetsAt: null });
  }
  return { plan: t.plan(usd(total, r.currency || 'USD'), Number.isFinite(soonest) ? day(soonest) : '', hm(checked)), windows, note: null };
}

export async function readApiCredit(id, dbPath = DEFAULT_BURGER_DB, now = Date.now()) {
  const provider = BURGER_PROVIDERS[id];
  return apiCreditSnapshot(provider, await readCacheValue(dbPath, `ApiCreditCache.v1.${provider}`), now);
}

// ---- the room's own spend tally (xAI only reports cost per call) ----

const KEEP_MS = 32 * 24 * 3600 * 1000;
const spendFile = (root) => path.join(root, 'data', 'api-spend.jsonl');

export function recordSpend(root, id, usd, at = Date.now()) {
  if (!(usd > 0)) return;
  try {
    fs.mkdirSync(path.dirname(spendFile(root)), { recursive: true });
    fs.appendFileSync(spendFile(root), JSON.stringify({ at, id, usd }) + '\n');
  } catch { /* a lost tally line must never break a turn */ }
}

// Today (local day) and last-30-days totals for one member. Old lines are dropped on read.
export function spendSnapshot(root, id, now = Date.now()) {
  const t = pick(T);
  let lines = [];
  try { lines = fs.readFileSync(spendFile(root), 'utf8').split('\n').filter(Boolean); } catch { /* none yet */ }
  const kept = [];
  let today = 0, month = 0, seen = false;
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!(rec.at > now - KEEP_MS)) continue;
    kept.push(line);
    if (rec.id !== id || !(rec.usd > 0)) continue;
    seen = true;
    if (rec.at >= now - 30 * 24 * 3600 * 1000) month += rec.usd;
    if (rec.at >= dayStart.getTime()) today += rec.usd;
  }
  if (kept.length < lines.length) { try { fs.writeFileSync(spendFile(root), kept.length ? kept.join('\n') + '\n' : ''); } catch { /* keep going */ } }
  return { plan: seen ? t.spend(usd(today), usd(month)) : t.noSpend, windows: [], note: null };
}

// Grok card: the room's spend line plus the weekly pool bar. `weekly` is UsageMonitor.grok
// (subscription billing via the grok CLI login). If it fails, the spend line still shows.
export async function grokApiUsage(root, weekly) {
  const s = spendSnapshot(root, 'grok');
  try {
    return { ...s, windows: (await weekly()).windows };
  } catch {
    return { ...s, plan: `${s.plan} · ${pick(T).noWeekly}` };
  }
}
