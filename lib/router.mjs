// Per-turn model routing: before each turn, decide whether a member runs on its
// default model or its boost model (진심모드 / Boost mode / 本気モード). Decided fresh every
// turn; when in doubt the answer is default (cheaper, faster).
//
// Boost triggers, strongest first:
//   1. a pending `/boost @member` command from the user
//   2. the user addresses the member and asks it to be serious ("진지하게", "seriously",
//      "本気で", ...)
//   3. a message addressed to the member asks for code / file work, a calculation,
//      or multi-step reasoning   (only in "auto" mode; AI-to-AI requests are rate limited)
// The member itself can also ask for boost in its reply ("boost": "why"); that is
// handled by the server after the default call.
//
// The patterns cover Korean, English and Japanese at once, whatever the room language.

import { AI_IDS, MEMBERS, mentions, atMentions, withJosa } from './members.mjs';
import { pick } from './i18n.mjs';

const T = {
  ko: {
    codeBlock: '코드 블록', fileWork: '파일 작업 요청', code: '코드 요청', math: '계산 요청', reasoning: '다단계 추론 질문',
    command: (user) => `${user} /boost`, userAsked: (user, w) => `${withJosa(user, user, '이/가')} "${w}"`,
  },
  en: {
    codeBlock: 'code block', fileWork: 'file work request', code: 'code request', math: 'calculation request',
    reasoning: 'multi-step reasoning question',
    command: (user) => `/boost from ${user}`, userAsked: (user, w) => `${user} said "${w}"`,
  },
  ja: {
    codeBlock: 'コードブロック', fileWork: 'ファイル作業の依頼', code: 'コードの依頼', math: '計算の依頼',
    reasoning: '多段階の推論が要る質問',
    command: (user) => `${user}の/boost`, userAsked: (user, w) => `${user}が「${w}」`,
  },
};
const tx = () => pick(T);

// [Korean, English, Japanese]
const SERIOUS = [
  /(진지하게|진지한\s*(답|대답|얘기)|진지\s*모드|진심\s*모드|각\s*잡고|각\s*잡아|제대로\s*(생각|답|따져|분석|검토|설계|풀어|해\s*봐|해줘)|깊게\s*생각|신중하게|꼼꼼하게\s*(봐|따져|생각))/,
  /\b(seriously|be serious|get serious|for real|boost mode|think (hard|carefully|it through|deeply)|deep dive|in depth|thoroughly|properly (think|answer|analy[sz]e|review|design))\b/i,
  /(本気で|本気モード|真面目に|まじめに|ガチで|ちゃんと(考え|答え|分析|検討|設計|やって|見て)|しっかり(考え|答え|見て|検討)|じっくり|深く考え|慎重に)/,
];
const REQUEST = [
  /(해\s*줘|해줄래|해\s*봐|해봐|해\s*볼래|줘|줄래|할\s*수\s*있어|가능해|부탁|알려|설명|풀어|계산|\?|？)/,
  /(\b(can you|could you|would you|will you|please|pls|help me|tell me|explain|show me|walk me through|solve|calculate)\b|\?)/i,
  /(して|してね|してください|してほしい|して欲しい|お願い|頼む|教えて|説明|解いて|計算|できる|作って|書いて|直して|\?|？)/,
];
const CODE_BLOCK = /```/;
const CODE = [
  /(코드|코딩|디버깅|디버그|버그\s*(좀|찾|고쳐)|리팩터|리팩토링|스크립트|알고리즘|함수|정규식|쿼리|구현|자바스크립트|파이썬|javascript|python|typescript|html|css)/i,
  /\b(code|coding|debug|debugging|bugs?|refactor|script|algorithm|function|regex|query|implement|javascript|python|typescript|html|css|sql)\b/i,
  /(コード|コーディング|デバッグ|バグ|リファクタ|スクリプト|アルゴリズム|関数|正規表現|クエリ|実装|javascript|python|typescript|html|css)/i,
];
const FILE_NOUN = [
  /(파일|문서|규칙서|기획서|설계서|명세|스펙|보고서|페이지|게임|앱|표로|\.(md|html|js|py|json|svg|csv))/i,
  /(\b(file|doc|document|rulebook|spec|report|page|game|app|table|readme)s?\b|\.(md|html|js|py|json|svg|csv)\b)/i,
  /(ファイル|ドキュメント|文書|ルールブック|企画書|設計書|仕様|報告書|ページ|ゲーム|アプリ|表に|\.(md|html|js|py|json|svg|csv))/i,
];
const FILE_VERB = [
  /(만들어|작성해|써\s*줘|써줘|써\s*봐|고쳐|수정해|정리해|추가해|구현해|짜\s*줘|짜줘|짜\s*봐|업데이트|바꿔\s*줘|옮겨)/,
  /\b(make|create|write|draft|fix|edit|update|add|implement|build|rewrite|move|put together)\b/i,
  /(作って|作成して|書いて|直して|修正して|まとめて|追加して|実装して|組んで|更新して|変えて|移して)/,
];
// [fork] K128: Match whole dates, short date ranges and phone numbers before arithmetic.
const DATE_YMD = /(?<!\d)\d{4}([./-])(?:0?[1-9]|1[0-2])\1(?:0?[1-9]|[12]\d|3[01])(?!\d)/g;
const DATE_MDY = /(?<!\d)(?:0?[1-9]|1[0-2])([./-])(?:0?[1-9]|[12]\d|3[01])\1\d{4}(?!\d)/g;
// [fork] Two-digit month 01-12 and day 01-31 on both sides, so "90.50 - 20.25" stays arithmetic. With / or . a bare dash
// also joins (12/24-12/26); with - it needs ~ or spaces.
const MD = '(?:0[1-9]|1[0-2])([./-])(?:0[1-9]|[12]\\d|3[01])';
const MD2 = '(?:0[1-9]|1[0-2])\\1(?:0[1-9]|[12]\\d|3[01])';
const SHORT_DATE_RANGE = new RegExp(`(?<![\\d./-])${MD}(?:\\s*~\\s*|\\s+-\\s+|(?<=[./]\\d{2})-)${MD2}(?![\\d./-])`, 'g');
// [fork] With "." the pair can also be decimals: it is arithmetic next to another operand, or when
// a minus joins a later "date" to an earlier one (10.25 - 10.15). 12.24 - 12.26 stays a date.
// [fork] A count after the range (- 2박, / 2 people) belongs to the plan, not to a sum.
const AFTER_DATES = /^\s*[-/]\s*\d+\s*(?:박|일|명|인|시|분|泊|日|名|人|時|分|(?:nights?|days?|people|persons?|guests?|adults?|rooms?|pax|[ap]m)\b)/i;
const dateRange = (range, sep, at, text) => (sep === '.' && (/\d\s*[+*/×÷^-]\s*$/.test(text.slice(Math.max(0, at - 20), at))
  || (!AFTER_DATES.test(text.slice(at + range.length)) && (/^\s*[+*/×÷^-]\s*\d/.test(text.slice(at + range.length))
  || (range.includes('-') && range.slice(0, 5) > range.slice(-5))))) ? range : '_');
const PHONE = /(?<!\d)\d{2,3}-\d{3,4}-\d{4}(?!\d)/g;
const MATH = [
  /(\d+(?:\.\d+)?\s*[+\-*/×÷^]\s*\d+(?:\.\d+)?\s*[+\-*/×÷^]\s*\d|확률|기댓값|방정식|적분|미분|증명|최적화|경우의\s*수|시간\s*복잡도|계산해)/,
  /\b(probability|expected value|equation|integral|derivative|prove|proof|optimi[sz]e|combinatorics|time complexity|calculate|compute)\b/i,
  /(確率|期待値|方程式|積分|微分|証明|最適化|場合の数|計算量|計算して)/,
];
const REASONING = [
  /(단계별로|차근차근|논리적으로|근거\s*(를|까지)|비교\s*분석|장단점|트레이드\s*오프|반례|추론해|따져\s*(봐|줘))/,
  /\b(step by step|logically|reasoning|pros and cons|trade-?offs?|counter-?examples?|compare and contrast|analy[sz]e|justify)\b/i,
  /(段階的に|順を追って|論理的に|根拠|比較して|長所と短所|メリットとデメリット|トレードオフ|反例|推論して)/,
];
const any = (list, text) => list.some((re) => re.test(text));
const firstMatch = (list, text) => list.map((re) => text.match(re)).find(Boolean) || null;

// Is message `m` aimed at member `id`?
function addressedTo(m, id, store) {
  if (store.byId.get(m.replyTo)?.from === id) return true;
  if (atMentions(m.text, id)) return true;
  return mentions(m.text, id);
}

function heavyReason(text) {
  const t = tx();
  if (CODE_BLOCK.test(text)) return t.codeBlock;
  if (any(FILE_NOUN, text) && any(FILE_VERB, text)) return t.fileWork;
  if (!any(REQUEST, text)) return null;
  if (any(CODE, text)) return t.code;
  // [fork] K128: Keep other expressions and word boundaries in the same message.
  const mathText = text.replace(DATE_YMD, '_').replace(DATE_MDY, '_').replace(SHORT_DATE_RANGE, dateRange).replace(PHONE, '_');
  if (any(MATH, mathText)) return t.math;
  if (any(REASONING, text)) return t.reasoning;
  return null;
}

export class Router {
  constructor(cfg) {
    this.cfg = cfg;
    this.pending = {};      // id -> {at} from /boost
    this.lastAuto = {};     // id -> ms, last boost caused by another AI's request
  }

  boostOf(id) {
    const b = this.cfg.agents[id]?.boost;
    return b && (b.model || b.effort) ? b : null;
  }

  // mode: 'auto' | 'manual' (only user commands / serious phrases) | 'off'
  decide(id, store, seen, mode) {
    if (mode === 'off' || !this.boostOf(id)) return null;
    const now = Date.now();

    const p = this.pending[id];
    if (p && now - p.at < 10 * 60000) {
      delete this.pending[id];
      return { by: 'command', reason: tx().command(this.cfg.userName) };
    }

    const fresh = store.after(seen).filter((m) => m.from !== id && m.from !== 'system' && m.text).slice(-8);
    for (const m of [...fresh].reverse()) {
      if (m.from !== 'user' || !addressedTo(m, id, store)) continue;
      const hit = firstMatch(SERIOUS, m.text);
      if (hit) return { by: 'user', reason: tx().userAsked(this.cfg.userName, hit[0].trim()), msg: m.id };
    }
    if (mode !== 'auto') return null;

    for (const m of [...fresh].reverse()) {
      if (!addressedTo(m, id, store)) continue;
      const why = heavyReason(m.text);
      if (!why) continue;
      if (m.from !== 'user') {
        // Members ask each other for work a lot; don't let that burn the boost quota.
        const cool = (this.cfg.boost?.aiRequestCooldownSec ?? 180) * 1000;
        if (now - (this.lastAuto[id] || 0) < cool) continue;
        this.lastAuto[id] = now;
      }
      return { by: 'context', reason: `${why} (#${m.id})`, msg: m.id };
    }
    return null;
  }

  // "/boost @Grok @Claude rest of the message" -> {ids, rest}; null if the text is not a command.
  static parseCommand(text) {
    const m = String(text).match(/^\/boost\b([\s\S]*)$/i);
    if (!m) return null;
    let rest = m[1].trim();
    const ids = [];
    for (;;) {
      const t = rest.match(/^@?([A-Za-z가-힣぀-ヿ一-鿿]+)\s*/);
      if (!t) break;
      const id = AI_IDS.find((a) => MEMBERS[a].aliases.includes(t[1].toLowerCase()));
      if (!id) break;
      if (!ids.includes(id)) ids.push(id);
      rest = rest.slice(t[0].length);
    }
    return { ids, rest: rest.trim() };
  }

  arm(id) {
    this.pending[id] = { at: Date.now() };
  }
}

// Exported for tests.
export const _test = { heavyReason, SERIOUS };
