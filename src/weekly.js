// weekly.js — 毎週の「言葉を直す日」（app層）。D1 の記録 → Claude で候補 → Jev で判定 → 自動の辞書・チャットワーク
import {
  candidateSystemPrompt,
  candidateUserMessage,
  parseCandidates,
  tryCandidate,
  jevQuestions,
  maskForJev,
  decide,
  mergeDict,
  speedStats,
  weeklyMessage,
  KEEP_DAYS,
} from "./core/weekly.js";
import { askClaudeForCandidates, askJev, postChatwork } from "./adapters/ai.js";

const DAY = 24 * 60 * 60 * 1000;

/** 自動の辞書（有効な物）。fn のたびに読むと遅くなるので、1分だけ覚えておく */
let autoCache = { at: 0, rows: [] };
export async function loadAutoDict(env, fresh) {
  if (!env.DB) return [];
  if (!fresh && Date.now() - autoCache.at < 60 * 1000) return autoCache.rows;
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, r, w, ctx FROM auto_dict WHERE active = 1 ORDER BY id"
    ).all();
    autoCache = { at: Date.now(), rows: results || [] };
  } catch (e) {
    /* 読めない時は自動の辞書なしで動く */
  }
  return autoCache.rows;
}

/** 1回分の記録を残す（返事を遅らせないよう waitUntil で呼ぶ） */
export function recordUse(env, row) {
  if (!env.DB) return Promise.resolve();
  return env.DB.prepare("INSERT INTO uses (at, kind, ms, bytes, raw, out, engine) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), row.kind, row.ms ?? null, row.bytes ?? null, row.raw ?? null, row.out ?? null, row.engine ?? null)
    .run()
    .catch(() => {});
}

/**
 * 毎週の見直しを1回やる。
 * @param {object} opt
 *   dry: true なら辞書に入れず・送らず・残さず、結果だけ返す（下見）
 *   records: [{raw,out}] を渡すとD1の代わりにそれを使う（1回目の試し用）
 *   send: false ならチャットワークへ送らない
 *   dict: Mac の辞書（あれば重複を避けるのに使う）
 */
export async function runWeekly(env, opt = {}) {
  const now = new Date();
  const since = new Date(now.getTime() - 7 * DAY).toISOString();
  let entries = [];
  let tMs = [];
  let pMs = [];
  if (Array.isArray(opt.records)) {
    entries = opt.records.map((x) => ({ raw: String(x.raw || ""), out: String(x.out || x.raw || "") }));
  } else if (env.DB) {
    const { results } = await env.DB.prepare("SELECT kind, ms, raw, out FROM uses WHERE at >= ? ORDER BY id").bind(since).all();
    for (const r of results || []) {
      if (r.kind === "p") {
        entries.push({ raw: r.raw, out: r.out });
        pMs.push(r.ms);
      } else if (r.kind === "t") tMs.push(r.ms);
    }
  }

  const auto = await loadAutoDict(env, true);
  const dict = mergeDict(opt.dict, auto);
  const reply = entries.length
    ? await askClaudeForCandidates(env, candidateSystemPrompt(), candidateUserMessage(entries, dict))
    : "<json>[]</json>";
  if (reply === null) throw new Error("候補を探す Claude が答えませんでした");
  const cands = parseCandidates(reply, dict);

  const items = [];
  let no = 0;
  for (const c of cands) {
    const t = tryCandidate(c, entries, c.uses);
    const state = {
      wrong: c.w,
      right: c.r,
      context: c.ctx || "(none: AI decides from context)",
      reason: c.why,
      examples: t.fixed.map((x) => ({ before: maskForJev(x.before), after: maskForJev(x.after) })),
      also_changed: t.others.map((x) => ({ before: maskForJev(x.before), after: maskForJev(x.after) })),
    };
    const scores = t.fixed.length ? await askJev(env, state, jevQuestions()) : null;
    no++;
    items.push({
      no,
      status: decide(scores),
      r: c.r,
      w: c.w,
      ctx: c.ctx,
      why: c.why,
      example: t.fixed[0] ? t.fixed[0].before : "",
      fix: scores ? scores.fix : null,
      harm: scores ? scores.harm : null,
    });
  }

  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const label = `${jst.getUTCMonth() + 1}/${jst.getUTCDate()}`;
  const message = weeklyMessage(label, items, entries.length, speedStats(tMs), speedStats(pMs));

  let sent = false;
  if (!opt.dry) {
    const at = now.toISOString();
    for (const it of items.filter((x) => x.status === "added")) {
      await env.DB.prepare(
        "INSERT INTO auto_dict (r, w, ctx, added_at, example, why, fix, harm) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(it.r, it.w, it.ctx || null, at, it.example, it.why, it.fix, it.harm).run();
    }
    autoCache.at = 0;
    await env.DB.prepare("INSERT INTO reviews (at, items, message) VALUES (?, ?, ?)").bind(at, JSON.stringify(items), message).run();
    await env.DB.prepare("DELETE FROM uses WHERE at < ?").bind(new Date(now.getTime() - KEEP_DAYS * DAY).toISOString()).run();
    // 全部自動で入った週は送らない（2026-11-16 ずく「自動反映の時は報告なしでいい」）。保留がある週だけ送る
    if (opt.send !== false && items.some((x) => x.status !== "added")) sent = await postChatwork(env, message);
  }
  return { entries: entries.length, items, message, sent, claudeRaw: opt.debug ? reply : undefined };
}

/**
 * 自動の辞書を手で触る（会話のAIが「言葉の直し 1」「戻す 2」を受けた時に使う）。
 * action: "list" | "add"（直近の見直しの保留を番号で入れる）| "remove"（番号の物を外す）| "last"（直近の見直し）
 */
export async function autoDictAction(env, body) {
  const action = String(body.action || "list");
  if (action === "list") {
    const { results } = await env.DB.prepare("SELECT * FROM auto_dict ORDER BY id").all();
    return { rows: results || [] };
  }
  const last = await env.DB.prepare("SELECT id, at, items, message FROM reviews ORDER BY id DESC LIMIT 1").first();
  const items = last ? JSON.parse(last.items) : [];
  if (action === "last") return { review: last ? { at: last.at, items, message: last.message } : null };
  const nos = (Array.isArray(body.nos) ? body.nos : []).map(Number);
  const picked = items.filter((it) => nos.includes(it.no));
  const done = [];
  for (const it of picked) {
    if (action === "add" && it.status !== "added") {
      await env.DB.prepare(
        "INSERT INTO auto_dict (r, w, ctx, added_at, example, why, fix, harm) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(it.r, it.w, it.ctx || null, new Date().toISOString(), it.example, it.why + "（ずくが選んだ）", it.fix, it.harm).run();
      it.status = "added";
      done.push(it.no);
    } else if (action === "remove") {
      await env.DB.prepare("UPDATE auto_dict SET active = 0 WHERE r = ? AND w = ? AND IFNULL(ctx,'') = ?")
        .bind(it.r, it.w, it.ctx || "").run();
      it.status = "removed";
      done.push(it.no);
    }
  }
  if (last && done.length) {
    await env.DB.prepare("UPDATE reviews SET items = ? WHERE id = ?").bind(JSON.stringify(items), last.id).run();
  }
  autoCache.at = 0;
  return { done, items };
}
