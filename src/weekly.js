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
  tuneParallel,
  planDictUpkeep,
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

/** 毎週の見直しが自動で変える設定（whisper_parallel など）。1分だけ覚えておく */
let settingsCache = { at: 0, map: {} };
export async function loadSettings(env, fresh) {
  if (!env.DB) return {};
  if (!fresh && Date.now() - settingsCache.at < 60 * 1000) return settingsCache.map;
  try {
    const { results } = await env.DB.prepare("SELECT key, value FROM settings").all();
    const map = {};
    for (const r of results || []) map[r.key] = r.value;
    settingsCache = { at: Date.now(), map };
  } catch (e) {
    /* 読めない時は決まった値で動く */
  }
  return settingsCache.map;
}

/** 1回分の記録を残す（返事を遅らせないよう waitUntil で呼ぶ） */
export function recordUse(env, row) {
  if (!env.DB) return Promise.resolve();
  return env.DB.prepare("INSERT INTO uses (at, kind, ms, bytes, raw, out, engine, tot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), row.kind, row.ms ?? null, row.bytes ?? null, row.raw ?? null, row.out ?? null, row.engine ?? null, row.tot ?? null)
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
  let tMsPrev = [];
  const since14 = new Date(now.getTime() - 14 * DAY).toISOString();
  if (Array.isArray(opt.records)) {
    entries = opt.records.map((x) => ({ raw: String(x.raw || ""), out: String(x.out || x.raw || "") }));
  } else if (env.DB) {
    const { results } = await env.DB.prepare("SELECT at, kind, ms, raw, out FROM uses WHERE at >= ? ORDER BY id").bind(since14).all();
    for (const r of results || []) {
      if (r.at < since) {
        if (r.kind === "t") tMsPrev.push(r.ms);
        continue;
      }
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

  // 速さ：文字起こしを同時に頼む本数を、その週の遅さで自動で決める（2026-12-01 ずく「全部自動で」）
  const settings = await loadSettings(env, true);
  const curParallel = Number(settings.whisper_parallel || 2);
  const tune = Array.isArray(opt.records)
    ? { next: curParallel, reason: "試しなので変えない" }
    : opt.tune === false
      ? { next: curParallel, reason: "月曜以外は変えない" }
      : tuneParallel(curParallel, tMs);
  const speed = {
    t: speedStats(tMs),
    tPrev: speedStats(tMsPrev),
    p: speedStats(pMs),
    parallel: { from: curParallel, to: tune.next, reason: tune.reason },
  };

  let sent = false;
  if (!opt.dry) {
    const at = now.toISOString();
    for (const it of items.filter((x) => x.status === "added")) {
      await env.DB.prepare(
        "INSERT INTO auto_dict (r, w, ctx, added_at, example, why, fix, harm) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(it.r, it.w, it.ctx || null, at, it.example, it.why, it.fix, it.harm).run();
    }
    autoCache.at = 0;
    await env.DB.prepare("INSERT INTO reviews (at, items, message, speed) VALUES (?, ?, ?, ?)")
      .bind(at, JSON.stringify(items), message, JSON.stringify(speed)).run();
    if (tune.next !== curParallel) {
      await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('whisper_parallel', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(String(tune.next), at).run();
      settingsCache.at = 0;
    }
    await env.DB.prepare("DELETE FROM uses WHERE at < ?").bind(new Date(now.getTime() - KEEP_DAYS * DAY).toISOString()).run();
    speed.dict = await upkeepDict(env, now);
    // 全部自動なので送らない（2026-12-01 ずく「基本私が確認しない」）。失敗した時だけ index.js が送る。
    // opt.send === true の時だけ（手で試す時）送る
    if (opt.send === true) sent = await postChatwork(env, message);
  }
  return { entries: entries.length, items, message, speed, sent, claudeRaw: opt.debug ? reply : undefined };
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
  const last = await env.DB.prepare("SELECT id, at, items, message, speed FROM reviews ORDER BY id DESC LIMIT 1").first();
  const items = last ? JSON.parse(last.items) : [];
  if (action === "last") return { review: last ? { at: last.at, items, message: last.message, speed: last.speed ? JSON.parse(last.speed) : null } : null };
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

/** 毎朝：辞書の片付け（同じ「正」をまとめる・上限に近ければ使われていない物を外す。2026-12-25） */
async function upkeepDict(env, now) {
  const { results: rows } = await env.DB.prepare("SELECT id, r, w, ctx, added_at FROM auto_dict WHERE active = 1 ORDER BY id").all();
  const { results: ents } = await env.DB.prepare("SELECT raw, out FROM uses WHERE kind = 'p' AND raw IS NOT NULL").all();
  const plan = planDictUpkeep(rows || [], ents || [], now.toISOString());
  for (const m of plan.merge) {
    await env.DB.prepare("UPDATE auto_dict SET w = ? WHERE id = ?").bind(m.w, m.keep).run();
    for (const id of m.drop) await env.DB.prepare("UPDATE auto_dict SET active = 0 WHERE id = ?").bind(id).run();
  }
  for (const id of plan.retire) await env.DB.prepare("UPDATE auto_dict SET active = 0 WHERE id = ?").bind(id).run();
  autoCache.at = 0;
  const left = await loadAutoDict(env, true);
  return { merged: plan.merge.reduce((n, m) => n + m.drop.length, 0), retired: plan.retire.length, active: left.length };
}
