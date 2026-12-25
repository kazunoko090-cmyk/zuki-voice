// Zuki Voice — Worker 入口（app層）
// core（ルール）と adapters（AI接続）を組み合わせて API にする。
// APIの戻り値は必ず同じ封筒： { ok:true, ... } か { ok:false, error:"..." }

import {
  cleanFillers,
  polishSystemPrompt,
  dictToHint,
  normalizeWav16,
  isPlausiblePolish,
  polishUserMessage,
  tidyPolished,
  stripWhisperPhantoms,
  applyContextDict,
  cleanTranscript,
  pickAfterRetry,
  LIMITS,
} from "./core/cleanup.js";
import {
  postChatwork,
  polishWithClaude,
  polishWithWorkersAI,
  transcribeLong,
} from "./adapters/ai.js";
import { splitM4a } from "./core/m4a.js";
import { mergeDict } from "./core/weekly.js";
import { loadAutoDict, loadSettings, recordUse, runWeekly, autoDictAction } from "./weekly.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const clock = { from: 0 };
      const res = await handleApi(request, env, url, ctx, clock);
      // サーバーでかかった時間（音声を受け取り終わってから）。Mac アプリが、通信の時間と分けて記録に書く（2026-12-25）
      if (clock.from) res.headers.set("x-zv-ms", String(Date.now() - clock.from));
      return res;
    }

    // それ以外は public/ の静的ファイル（landing / app）
    return env.ASSETS.fetch(request);
  },

  // 毎週の言葉の直し（wrangler.toml の crons。月曜 8:00 日本時間）
  async scheduled(event, env, ctx) {
    // 失敗した時だけは知らせる（黙って止まっているのに気づけないため）
    ctx.waitUntil(
      // 毎朝 8:00（日本時間）。速さ（同時に頼む本数）の調整は月曜の朝だけ（1週間分で決めるため）
      runWeekly(env, { tune: new Date(event.scheduledTime + 9 * 3600 * 1000).getUTCDay() === 1 }).catch((e) =>
        postChatwork(env, `[info][title]⚠ Zuki Voice 言葉の直しが失敗[/title]${String((e && e.message) || e).slice(0, 80)}\nAIに「Zuki Voice 言葉の直し 失敗」と伝えてください[/info]`)
      )
    );
  },
};

async function handleApi(request, env, url, ctx, clock) {
  const tStart = Date.now(); // 受け取ってから返すまでの全部の時間（D1 を読む分も入る）
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders() });
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "POST only" }, 405);
  }

  // 合言葉（APP_PASSWORD）があれば、それを持っている呼び出しだけ通す（Mac アプリは key ファイル、ブラウザ版は初回に入力）。
  // 無い間だけ、見た目（Mac アプリの UA か、このサイト自身の画面か）で見分ける
  // 外注さん用の合言葉（GUEST_PASSWORD）：文字起こしと整えるだけ。話した記録は残さず、毎朝の辞書づくりに混ぜない。
  // ずくの合言葉と別なので、外注さんの分だけ変えられる（2026-12-05 ずく「専用を作って」）
  let guest = false;
  if (env.APP_PASSWORD) {
    const k = request.headers.get("x-app-key") || "";
    if (env.GUEST_PASSWORD && k === env.GUEST_PASSWORD) {
      guest = true;
      if (url.pathname !== "/api/transcribe" && url.pathname !== "/api/polish") {
        return json({ ok: false, error: "forbidden" }, 403);
      }
    } else if (k !== env.APP_PASSWORD) {
      return json({ ok: false, error: "unauthorized" }, 401);
    }
  } else {
    const ua = request.headers.get("user-agent") || "";
    const origin = request.headers.get("origin") || "";
    if (!ua.includes("ZukiVoice/") && origin !== url.origin) {
      return json({ ok: false, error: "forbidden" }, 403);
    }
  }
  if (env.LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return json({ ok: false, error: "too many requests" }, 429);
  }

  // D1 の2つ（自動の辞書・設定）は、音声を受け取っている間に同時に読み始める（順番に読むと、その分待つため。2026-12-25）
  const autoP = loadAutoDict(env);
  const settingsP = url.pathname === "/api/transcribe" ? loadSettings(env) : null;

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, error: "bad json" }, 400);
  }
  clock.from = Date.now();

  // 毎週の見直しの下見・手動の実行、自動の辞書の出し入れ（合言葉つきの時だけ）
  if (url.pathname === "/api/weekly") {
    if (!env.APP_PASSWORD) return json({ ok: false, error: "forbidden" }, 403);
    try {
      return json({ ok: true, ...(await runWeekly(env, body || {})) });
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 500);
    }
  }
  if (url.pathname === "/api/autodict") {
    if (!env.APP_PASSWORD) return json({ ok: false, error: "forbidden" }, 403);
    return json({ ok: true, ...(await autoDictAction(env, body || {})) });
  }

  // 本人の辞書に、毎週の見直しで入れた自動の辞書を足す
  if (body && typeof body === "object") body.dict = mergeDict(body.dict, await autoP);
  if (guest && body && typeof body === "object") delete body.debug;
  const keep = (row) => {
    if (!guest && !body.nolog && !body.debug && ctx) ctx.waitUntil(recordUse(env, { ...row, tot: Date.now() - tStart }));
  };
  if (url.pathname === "/api/transcribe") return apiTranscribe(env, body, keep, settingsP, tStart);
  if (url.pathname === "/api/polish") return apiPolish(env, body, keep);
  return json({ ok: false, error: "not found" }, 404);
}

// ---- 文字起こし：音声(base64) → テキスト ----
async function apiTranscribe(env, body, keep, settingsP, tStart) {
  const audio = String((body && body.audio) || "");
  if (!audio) return json({ ok: false, error: "no audio" }, 400);
  // base64は実データの約4/3倍
  if (audio.length > (LIMITS.maxAudioBytes * 4) / 3) {
    return json({ ok: false, error: "audio too large" }, 413);
  }
  const settings = (await settingsP) || {};
  // 試すときだけ（debug）ヒントと同時に頼む本数を上書きできる
  const hint = body && body.debug && typeof body.hint === "string" ? body.hint : dictToHint(body && body.dict);
  const t0 = Date.now();
  const parts = body.debug && body.nosplit ? null : splitLong(audio);
  const r = await transcribeLong(env, louder(audio), parts, hint, body.debug && body.parallel ? body.parallel : settings.whisper_parallel, cleanTranscript, pickAfterRetry);
  const text = r.text ? stripWhisperPhantoms(r.text) : "";
  const engine = text ? r.engine : "failed";
  keep({ kind: "t", ms: Date.now() - t0, bytes: Math.round((audio.length * 3) / 4), engine, raw: engine === "whisper" || engine === "whisper-split" ? null : String(r.raw || r.text || "").slice(0, 4000) || null });
  if (!text) {
    return json({ ok: false, error: "transcribe failed" }, 502);
  }
  if (body.debug) return json({ ok: true, text, engine, debug: { before: t0 - tStart, ai: Date.now() - t0, parts: parts ? parts.length : 1 } });
  return json({ ok: true, text });
}

// ---- 整形：テキスト → フィラー除去・整った文章 ----
async function apiPolish(env, body, keep) {
  const dict = body && body.dict;
  const text = applyContextDict(String((body && body.text) || "").slice(0, LIMITS.maxPolishChars), dict);
  if (!text.trim()) return json({ ok: false, error: "no text" }, 400);
  const style = String((body && body.style) || "clean");
  const system = polishSystemPrompt(style, dict);
  const msg = polishUserMessage(text);

  // Claude → Workers AI → ルールベース の順に試す。
  // 元の発言からかけ離れた結果（頼みごとに勝手に答えた等）は採用しない
  const ok = (s) => {
    if (s === null) return null;
    const t = tidyPolished(s);
    return t && isPlausiblePolish(text, t, style, dict) ? t : null;
  };
  const t0 = Date.now();
  // 試すときだけ（debug）モデルを上書きできる。ふだんは wrangler.toml の POLISH_MODEL
  // なかなか返らない時は、同じ頼みをもう1本出して早い方を使う（2026-12-25。たまに30秒以上かかる回があったため）
  const model = body && body.debug ? body.model : undefined;
  const claudeRaw = await hedged(() => polishWithClaude(env, system, msg, model), 2500 + text.length * 6);
  let out = ok(claudeRaw);
  let engine = "claude";
  // Workers AI（Llama）は頼みごとに答えてしまうことが多いので、Claude が使えないときの代打だけにする
  if (out === null && claudeRaw === null) {
    out = ok(await polishWithWorkersAI(env, system, msg));
    engine = "workers-ai";
  }
  if (body && body.debug) {
    return json({ ok: true, debug: { claudeRaw, accepted: out, ms: Date.now() - t0 } });
  }
  if (out === null) {
    const r = cleanFillers(text);
    out = r.text;
    engine = "rules";
  }
  const final = applyContextDict(out, dict);
  keep({ kind: "p", ms: Date.now() - t0, raw: String((body && body.text) || "").slice(0, 4000), out: final, engine });
  return json({ ok: true, text: final, engine });
}

/**
 * fn を1本走らせ、waitMs たっても返らなければもう1本走らせて、先に中身が返った方を使う。
 * どちらも null（失敗）なら null。
 */
async function hedged(fn, waitMs) {
  const a = fn();
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r("late"), waitMs)));
  const first = await Promise.race([a, late]);
  clearTimeout(timer);
  if (first !== "late") return first;
  const notNull = (p) => p.then((v) => (v === null ? Promise.reject(new Error("null")) : v));
  return Promise.any([notNull(a), notNull(fn())]).catch(() => null);
}

// 長い m4a（約40秒から）を声の切れ目で分けて base64 の並びにする。短い・ほかの形は null
function splitLong(b64) {
  if (b64.length < 100 * 1024) return null; // 約75KB＝20秒未満は見るまでもない
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parts = splitM4a(bytes);
    return parts && parts.map(toB64);
  } catch (e) {
    return null;
  }
}

function toB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// base64 の WAV を音量補正して base64 に戻す（WAV以外はそのまま）
function louder(b64) {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const out = normalizeWav16(bytes);
    if (out === bytes) return b64;
    let s = "";
    for (let i = 0; i < out.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    }
    return btoa(s);
  } catch (e) {
    return b64;
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-app-key",
  };
}
