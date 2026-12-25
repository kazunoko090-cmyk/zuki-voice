// adapters/ai.js — 外部AIへの実際の接続（Claude API / Workers AI）
// ここには「どう繋ぐか」だけを書く。何を頼むか（プロンプト）は core が決める。

/**
 * Claude で整形する。鍵が無い・失敗したら null を返す（上位でフォールバック）。
 * model は wrangler.toml の POLISH_MODEL（試すときだけ debug で上書きできる）。
 * Haiku 5.5 は temperature を受け付けず、考える時間（thinking）が既定で入るので、切って速くする。
 * 指示文はほぼ毎回同じなので、先頭をキャッシュして読み込みの時間を減らす（Haiku 4.5 は短すぎて効かない）。
 * @returns {Promise<string|null>}
 */
export async function polishWithClaude(env, system, text, model) {
  if (!env.ANTHROPIC_API_KEY) return null;
  const m = model || env.POLISH_MODEL || "claude-haiku-4-5";
  const body = {
    model: m,
    max_tokens: 3000,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: text }],
  };
  if (m === "claude-haiku-4-5") body.temperature = 0;
  else body.thinking = { type: "disabled" };
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (d.stop_reason === "refusal") return null;
    const out = (d.content || [])
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("")
      .trim();
    return out || null;
  } catch (e) {
    return null;
  }
}

/**
 * Workers AI のLLMで整形する（Claudeの鍵が無いときの代打）。失敗したら null。
 * @returns {Promise<string|null>}
 */
export async function polishWithWorkersAI(env, system, text) {
  if (!env.AI) return null;
  try {
    const d = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages: [
        { role: "system", content: system },
        { role: "user", content: text },
      ],
      max_tokens: 2000,
    });
    const out = String((d && d.response) || "").trim();
    return out || null;
  } catch (e) {
    return null;
  }
}

/**
 * 長い録音は、声の切れ目で分けた物（parts）を並べて頼み、つなげて返す（2026-12-25）。
 * 1かたまりでも聞き取れなければ、話した分が欠けないように、分けずに全部を頼み直す。
 * @param {string[]|null} parts 分けた音声（base64）。短い録音は null
 */
export async function transcribeLong(env, audioBase64, parts, hint, parallel, check, pick) {
  if (env.AI && parts && parts.length > 1) {
    // 同時に頼めるのは6本までなので、分けた数に合わせて1かたまりの本数を減らす
    const k = Math.max(1, Math.min(2, Math.floor(6 / parts.length)));
    const got = await Promise.all(parts.map((p) => transcribeWithWhisper(env, p, hint, k, check, pick).catch(() => null)));
    if (got.every((g) => g && g.text && g.engine !== "whisper-old")) {
      return { text: got.map((g) => g.text).join(" "), engine: "whisper-split" };
    }
  }
  return transcribeWithWhisper(env, audioBase64, hint, parallel, check, pick);
}

/**
 * Workers AI の Whisper で文字起こしする。
 * @param {string} audioBase64 音声データ（base64）
 * @param {string} [hint] 個人辞書の単語ヒント（initial_promptで認識をその表記に寄せる）
 * @returns {Promise<string|null>} 文字起こしテキスト。失敗したら null
 */
export async function transcribeWithWhisper(env, audioBase64, hint, parallel, check, pick) {
  if (!env.AI) return { text: null, engine: "failed" };
  // 同じ音声を turbo に2〜3本同時に頼み、先に返ってきた方を使う（2026-11-16）。
  // Workers AI は同じ音声でも 1秒〜5秒とムラがあり、遅い方に当たった時の待ちを減らすため。
  // 自動判定だと小声の日本語を英語と誤認することがあるので、日本語に固定する
  // 2026-12-25：結果を check で確かめ（決まり文句だけ・ヒントの写し・繰り返しの暴走は外す）、
  //   なかなか返らない時は途中で2本足し、全部だめならヒント無しでやり直す
  const head = "以下は日本語の音声です。";
  let loose = ""; // 確かめで外れた物（記録に残して、後で原因を見るため。入力はしない）
  let answered = false; // turbo が（空でも）返事をしたか。故障と無音を分けるため
  const run = async (prompt, extra) => {
    const d = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: audioBase64,
      language: "ja",
      vad_filter: true, // 無音部分を飛ばす（無音から「ご視聴ありがとうございました」を作るのを防ぐ）
      initial_prompt: prompt,
      ...(extra || {}),
    });
    answered = true;
    const raw = String((d && d.text) || "").trim();
    const t = check ? check(raw, prompt) : raw;
    if (!t) {
      if (!loose && raw) loose = raw;
      throw new Error("empty");
    }
    return t;
  };
  const many = (prompt, extra, k) => Promise.any(Array.from({ length: k }, () => run(prompt, extra)));
  const ok = (t) => ({ t });
  const ng = () => ({ t: null });

  const n = Math.min(3, Math.max(1, Number(parallel) || 2));
  const prompt = head + (hint || "");
  const kb = (audioBase64.length * 0.75) / 1024;
  const lateMs = 2500 + Math.round(kb * 8); // 50KB→約2.9秒・330KB→約5.1秒 たっても返らなければ足す
  const first = many(prompt, null, n).then(ok, ng);
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r("late"), lateMs)));
  let got = await Promise.race([first, late]);
  clearTimeout(timer);
  if (got === "late") got = await Promise.any([first.then((x) => (x.t ? x : Promise.reject())), many(prompt, null, 2)]).then((x) => (typeof x === "string" ? { t: x } : x), ng);
  if (got && got.t) return { text: got.t, engine: "whisper" };

  // ヒントを外し、前の文に引っぱられない設定でやり直す（写し・暴走を避けるため）。
  // 片方は「無音を飛ばす」も切る（小さい声まで無音として飛ばされた時に拾うため）
  try {
    const retry = { condition_on_previous_text: false };
    const before = loose;
    const plain = await Promise.any([run(head, retry), run(head, { ...retry, vad_filter: false })]);
    return { text: pick && before ? pick(before, plain, prompt) : plain, engine: "whisper-nohint", raw: before };
  } catch (e) {
    /* 次へ */
  }
  // 旧 whisper は、turbo が故障した時と、長く話したのに空の時（約20秒以上）だけ。
  // 短い無音を渡すと、8〜10秒待った末に「Thank you.」のような言っていない文が入っていた
  if (!answered || kb > 100) try {
    const bytes = base64ToBytes(audioBase64);
    const d = await env.AI.run("@cf/openai/whisper", { audio: [...bytes] });
    const raw = String((d && d.text) || "").trim();
    const t = check ? check(raw, "") : raw;
    if (t) return { text: t, engine: "whisper-old" };
    if (!loose && raw) loose = raw;
  } catch (e) {
    /* 次へ */
  }
  return { text: null, engine: "failed", raw: loose };
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 1週間分の記録から、誤変換の候補を Claude に探してもらう（毎週の言葉の直し）。
 * @returns {Promise<string|null>} Claude の返事の文字（<json>…</json> を含む）。失敗したら null
 */
export async function askClaudeForCandidates(env, system, userText) {
  if (!env.ANTHROPIC_API_KEY) return null;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        max_tokens: 16000,
        fallbacks: "default",
        output_config: { effort: "medium" },
        system,
        messages: [{ role: "user", content: userText }],
      }),
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (d.stop_reason === "refusal") return null;
    return (d.content || []).filter((x) => x.type === "text").map((x) => x.text).join("") || null;
  } catch (e) {
    return null;
  }
}

/**
 * Jev（TypeSafe AI）に はい／いいえ の確からしさ（0〜1）を聞く。使えない時は null。
 * @param {object} state 判断材料（伏せ字にしてから渡すこと）
 * @param {object} questions { 名前: { type:"noul", instructions, criteria? } }
 * @returns {Promise<Object<string,number>|null>}
 */
export async function askJev(env, state, questions) {
  if (!env.TYPESAFE_API_KEY) return null;
  try {
    const r = await fetch(env.TYPESAFE_URL || "https://api.typesafe.ai/v1/systemone", {
      method: "POST",
      headers: { authorization: "Bearer " + env.TYPESAFE_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ model: "jev-latest", state, questions }),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const ans = (d && d.answers) || {};
    const out = {};
    for (const q of Object.keys(questions)) {
      const v = Number(ans[q] && ans[q].noul);
      if (!Number.isFinite(v)) return null;
      out[q] = v;
    }
    return out;
  } catch (e) {
    return null;
  }
}

/** チャットワークの部屋へ送る。送れたら true */
export async function postChatwork(env, body) {
  if (!env.CHATWORK_API_TOKEN || !env.CHATWORK_ROOM) return false;
  try {
    const r = await fetch(`https://api.chatwork.com/v2/rooms/${env.CHATWORK_ROOM}/messages`, {
      method: "POST",
      headers: { "x-chatworktoken": env.CHATWORK_API_TOKEN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ body }).toString(),
    });
    return r.ok;
  } catch (e) {
    return false;
  }
}
