// core/weekly.js — 毎週の「言葉を直す日」のルール（純粋関数だけ。fetch・env・D1を書かない）
//
// 1週間分の記録（聞き取った文 → 入力した文）から、Claude が誤変換の候補を出し、
// Jev が「直すべき誤変換か」「正しい言葉まで変えてしまわないか」を判定する。
// 両方とも確かなものだけを自動の辞書へ入れ、迷うものは保留にしてずくに番号で見せる。

import { applyContextDict, LIMITS } from "./cleanup.js";

/** 自動で入れる基準（Jev の確からしさ）。これより迷う物だけ保留にしてずくが選ぶ。
 *  2026-11-16 ずく「上記レベルは全部自動で反映させて」：1回目の4件（直す0.61〜0.91・巻き込み0.20〜0.44）が全部入る線にした */
export const AUTO_RULE = { minFix: 0.6, maxHarm: 0.45 };
/** 記録を残す日数 */
export const KEEP_DAYS = 28;
/** Claude に見せる最大件数・1件の最大文字数（長すぎる週は新しい方から） */
const MAX_ENTRIES = 400;
const MAX_CHARS = 400;

/** Claude への指示（候補探し）。辞書の入れ方の決まりは zuki-voice スキルの 2-A と同じ */
export function candidateSystemPrompt() {
  return [
    "あなたは、ずく（藤井一希）専用の音声入力 Zuki Voice の個人辞書係。",
    "ずくが1週間に話した記録（聞き取った文 → 入力された文）を読み、音声認識の誤変換（言った言葉と違う漢字・単語になった所）を見つけて、辞書に入れる形で返す。",
    "【見つけるもの】文の流れから、話し手が実際に言った言葉が別の表記になっていると分かる所。例：「これ制度どうですか」は精度を聞いているので 制度→精度。固有名詞・サービス名・カタカナ語の聞き間違いも入る。",
    "【見つけないもの】言い回し・語尾・句読点の好み、フィラー、文の意味が分からない所、確信の持てない所。迷うものは出さない。今の辞書にすでにあるものは出さない。",
    "【入れ方の決まり】",
    "・間違った言葉（w）が普段まず使わない言葉なら ctx は空にする。",
    "・間違った言葉が実在して普通に使う言葉（制度・蒸気・A など）なら、必ず ctx（その言葉のすぐ後ろに続く言葉を | 区切り）を付け、誤変換が起きた場面だけで置き換わるようにする。ctx に「、」「。」「から」「って」は入れない。名前として使う言葉なら、後ろに付く助詞（に|の|で|と|が|を|へ|は）だけにする。",
    "・実在する言葉（称号・制度など）には、助詞1文字だけの ctx（を・の・が など）を付けない。「称号を得た」のような正しい使い方まで変わってしまう（2026-11-16 に実際に起きた）。動詞や名詞の続き方（でき|して|の件 など）にする。",
    "・ctx は短すぎると正しい使い方まで巻き込む。記録に出てきた続き方を中心に、その誤変換でしか起きない続き方にする。",
    "・w が複数あるときは「、」で区切る。r は正しい表記1つ。",
    "【返し方】説明の後、最後に <json>[{\"r\":\"精度\",\"w\":\"制度\",\"ctx\":\"どう|が上が|を上げ\",\"uses\":[3],\"why\":\"精度を聞いている\"}]</json> の形で返す。uses は根拠の記録の番号。見つからなければ <json>[]</json>。",
  ].join("\n");
}

/**
 * Claude に渡す本文を作る。
 * @param {Array<{raw:string,out:string}>} entries 1週間分の記録（古い順）
 * @param {Array<{r:string,w?:string,ctx?:string}>} dict 今の辞書（Mac の辞書＋自動の辞書）
 */
export function candidateUserMessage(entries, dict) {
  const list = pickEntries(entries)
    .map((e, i) => `${i + 1}. 聞き取り「${clip(e.raw)}」→ 入力「${clip(e.out)}」`)
    .join("\n");
  const d = (Array.isArray(dict) ? dict : [])
    .map((x) => `${x.r}${x.w ? `（誤：${x.w}${x.ctx ? `／後ろ：${x.ctx}` : ""}）` : ""}`)
    .join("、");
  return `<dict>\n${d || "（なし）"}\n</dict>\n<records>\n${list || "（なし）"}\n</records>`;
}

/** 記録を Claude に渡す分だけにする（新しい方から MAX_ENTRIES 件、古い順に並べ直す） */
export function pickEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((e) => e && e.raw).slice(-MAX_ENTRIES);
}

function clip(s) {
  return String(s || "").replace(/\s+/g, " ").slice(0, MAX_CHARS);
}

/**
 * Claude の返事から候補を取り出し、決まりに合わないものを落とす。
 * @returns {Array<{r:string,w:string,ctx:string,uses:number[],why:string}>}
 */
export function parseCandidates(text, dict) {
  const m = String(text || "").match(/<json>([\s\S]*?)<\/json>/);
  if (!m) return [];
  let arr;
  try {
    arr = JSON.parse(m[1]);
  } catch (e) {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const have = new Set();
  for (const x of Array.isArray(dict) ? dict : []) {
    for (const w of splitWords(x && x.w)) have.add(w + "→" + x.r);
  }
  const out = [];
  for (const c of arr.slice(0, 20)) {
    const r = String((c && c.r) || "").trim().slice(0, 40);
    const ws = splitWords(c && c.w).filter((w) => w !== r && !have.has(w + "→" + r));
    const ctx = splitCtx(c && c.ctx);
    if (!r || !ws.length) continue;
    if (ctx.some((x) => /[、。]|から|って/.test(x))) continue; // 動詞まで巻き込む（スキル 2-A の決まり）
    out.push({
      r,
      w: ws.join("、"),
      ctx: ctx.join("|"),
      uses: (Array.isArray(c.uses) ? c.uses : []).map(Number).filter(Number.isFinite).slice(0, 5),
      why: String((c && c.why) || "").slice(0, 80),
    });
  }
  return out;
}

function splitWords(s) {
  return String(s || "").split(/[、,]/).map((x) => x.trim()).filter(Boolean).slice(0, 6);
}
function splitCtx(s) {
  return String(s || "").split("|").map((x) => x.trim()).filter(Boolean).slice(0, 20);
}

/**
 * 候補を1週間の記録に当ててみて、直る文・変わってしまう文を分ける（Jev の判断材料）。
 * ctx 付きは機械的に置き換えた結果を、ctx 無しは間違った言葉を含む文をそのまま並べる。
 */
export function tryCandidate(c, entries, usedIdx) {
  const picked = pickEntries(entries);
  const used = new Set((usedIdx || []).map((n) => n - 1));
  const ws = splitWords(c.w);
  const fixed = [];
  const others = [];
  picked.forEach((e, i) => {
    const raw = String(e.raw);
    if (!ws.some((w) => raw.includes(w))) return;
    const after = c.ctx ? applyContextDict(raw, [{ r: c.r, w: c.w, ctx: c.ctx }]) : raw;
    if (c.ctx && after === raw) return; // ctx に当たらない文は変わらない
    const row = { before: clip(raw), after: c.ctx ? clip(after) : "（AIが文脈で直す）" };
    (used.has(i) ? fixed : others).push(row);
  });
  return { fixed: fixed.slice(0, 5), others: others.slice(0, 8) };
}

/** Jev への問い。fix は高いほど良い、harm は低いほど良い */
export function jevQuestions() {
  return {
    fix: {
      type: "noul",
      instructions:
        "This is a Japanese speech-to-text personal dictionary rule: when the transcript says `wrong`, it should be `right` (only before `context` if given). Looking at `examples` (transcript before → after the rule), did the speaker clearly say `right`, so `wrong` is a speech-recognition mistake?",
      criteria: {
        true: "In the examples the meaning only makes sense with `right`; `wrong` is a mis-transcription",
        false: "`wrong` could be what the speaker meant, or the examples are unclear",
      },
    },
    harm: {
      type: "noul",
      instructions:
        "Would this rule also change sentences where `wrong` is the word the speaker really meant? Consider `also_changed` (other sentences from the same week that the rule would touch) and ordinary Japanese usage of `wrong` followed by `context`.",
      criteria: {
        true: "The rule would likely rewrite a correct use of `wrong`",
        false: "The rule only fires where `wrong` is a mis-transcription",
      },
    },
  };
}

/** Jev に渡す前に、メール・電話番号・URLの後ろ・鍵のような長い文字列を伏せる（米国のサーバーへ送るため） */
export function maskForJev(text) {
  return String(text || "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[メール]")
    .replace(/(?<!\d)(?:\+?\d{1,3}[- ]?)?\d{2,4}-\d{2,4}-\d{3,4}(?!\d)/g, "[電話]")
    .replace(/(https?:\/\/[^\s?#)]+)[?#][^\s)]*/g, "$1?[伏せ]")
    .replace(/(?<![A-Za-z0-9])[A-Za-z0-9_\-]{32,}(?![A-Za-z0-9])/g, "[鍵らしき文字]");
}

/** Jev の答えから、自動で入れるか保留かを決める */
export function decide(scores) {
  if (!scores) return "held";
  return scores.fix >= AUTO_RULE.minFix && scores.harm <= AUTO_RULE.maxHarm ? "added" : "held";
}

/**
 * Mac・ブラウザから来た辞書に、自動の辞書を足す（本人が入れた方を優先・上限まで）。
 * 同じ「誤→正」がすでにあれば足さない。
 */
export function mergeDict(dict, auto) {
  const base = Array.isArray(dict) ? dict.slice(0, LIMITS.maxDictEntries) : [];
  if (!Array.isArray(auto) || !auto.length) return base;
  const have = new Set(base.map((d) => `${(d && d.r) || ""}|${(d && d.w) || ""}|${(d && d.ctx) || ""}`));
  const out = base.slice();
  for (const a of auto) {
    if (out.length >= LIMITS.maxDictEntries) break;
    const e = { r: a.r, w: a.w };
    if (a.ctx) e.ctx = a.ctx;
    const k = `${e.r}|${e.w || ""}|${e.ctx || ""}`;
    if (!have.has(k)) {
      have.add(k);
      out.push(e);
    }
  }
  return out;
}

/** 真ん中と最大（秒・小数1桁） */
export function speedStats(msList) {
  const v = (msList || []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const med = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  return { n: v.length, median: Math.round(med / 100) / 10, max: Math.round(v[v.length - 1] / 100) / 10 };
}

/**
 * チャットワークの文面（chatwork-message の型：タイトルで要件、記号で状態、最後に1行）。
 * @param {string} dateLabel 例 "11/23"
 * @param {Array<{no:number,status:string,r:string,w:string}>} items
 */
export function weeklyMessage(dateLabel, items, uses, tStats, pStats) {
  const lines = [];
  if (!items.length) lines.push("✅ 直す言葉はありませんでした");
  for (const it of items) {
    const first = String(it.w).split("、")[0];
    lines.push(`${it.status === "added" ? "✅" : "⚠"}${it.no} ${first}→${it.r}${it.status === "added" ? "" : "（保留）"}`);
  }
  lines.push(`話した回数 ${uses}回`);
  if (tStats) lines.push(`文字起こし 真ん中${tStats.median}秒／最大${tStats.max}秒`);
  if (pStats) lines.push(`整え 真ん中${pStats.median}秒／最大${pStats.max}秒`);
  const held = items.some((it) => it.status !== "added");
  lines.push(held ? "保留を入れる・戻す時は「言葉の直し 番号」" : "戻す時は「言葉の直し 戻す 番号」");
  return `[info][title]🎙 Zuki Voice 言葉の直し ${dateLabel}[/title]${lines.join("\n")}[/info]`;
}
