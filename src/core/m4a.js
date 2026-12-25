// core/m4a.js — 長い録音（Mac アプリが送る AAC の m4a）を、声の切れ目で分ける（純粋関数だけ）
//
// Whisper は長さに比例して待つ（60秒を超えると 6〜17秒）。分けて並べて頼むと、待ちが1かたまり分で済む（2026-12-25）。
// 音は作り直さない。m4a の中の AAC のフレームを、そのまま ADTS という形に入れ直すだけ。

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const name = (b, o) => String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);

/** path（例 ["moov","trak"]）の箱を探して { o: 中身の始まり, end } を返す */
function findBox(b, path, start, end) {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o);
    let head = 8;
    if (size === 1) {
      size = u32(b, o + 8) * 4294967296 + u32(b, o + 12);
      head = 16;
    } else if (size === 0) size = end - o;
    if (size < head || o + size > end) return null;
    if (name(b, o) === path[0]) {
      const box = { o: o + head, end: o + size };
      return path.length === 1 ? box : findBox(b, path.slice(1), box.o, box.end);
    }
    o += size;
  }
  return null;
}

/** m4a から AAC のフレームの位置と大きさ・音の設定を読む。読めない形なら null */
export function readM4a(b) {
  if (!b || b.length < 64 || name(b, 0) !== "ftyp") return null;
  const stbl = findBox(b, ["moov", "trak", "mdia", "minf", "stbl"], 0, b.length);
  if (!stbl) return null;
  const get = (n) => findBox(b, [n], stbl.o, stbl.end);
  const stsz = get("stsz");
  const stsc = get("stsc");
  const stco = get("stco"); // co64（4GB超）は使わない
  const stsd = get("stsd");
  if (!stsz || !stsc || !stco || !stsd) return null;

  // esds の中の AudioSpecificConfig（05 タグ）
  let asc = null;
  for (let i = stsd.o; i + 8 < stsd.end; i++) {
    if (b[i] === 0x65 && b[i + 1] === 0x73 && b[i + 2] === 0x64 && b[i + 3] === 0x73) {
      for (let j = i + 8; j + 3 < stsd.end; j++) {
        if (b[j] !== 0x04) continue; // DecoderConfig
        let k = j + 1;
        while (b[k] & 0x80) k++;
        k += 1 + 13; // 長さの最後の1バイト＋固定の13バイト
        if (b[k] !== 0x05) continue;
        k++;
        while (b[k] & 0x80) k++;
        asc = [b[k + 1], b[k + 2]];
        break;
      }
      break;
    }
  }
  if (!asc) return null;
  const type = asc[0] >> 3;
  const freq = ((asc[0] & 7) << 1) | (asc[1] >> 7);
  const ch = (asc[1] >> 3) & 15;
  const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
  if (type !== 2 || !RATES[freq] || !ch) return null; // AAC-LC だけ

  const fixed = u32(b, stsz.o + 4);
  const count = u32(b, stsz.o + 8);
  const chunks = u32(b, stco.o + 4);
  const runs = u32(b, stsc.o + 4);
  if (count > 200000 || chunks > 200000) return null; // 1時間を超える・壊れた物は見ない
  const frames = [];
  let s = 0;
  let run = 0;
  for (let c = 1; c <= chunks && s < count; c++) {
    while (run + 1 < runs && u32(b, stsc.o + 8 + (run + 1) * 12) <= c) run++;
    const per = u32(b, stsc.o + 8 + run * 12 + 4);
    let at = u32(b, stco.o + 8 + (c - 1) * 4);
    for (let i = 0; i < per && s < count; i++, s++) {
      const size = fixed || u32(b, stsz.o + 12 + s * 4);
      if (!size || at + size > b.length) return null;
      frames.push([at, size]);
      at += size;
    }
  }
  if (frames.length !== count || !count) return null;
  return { frames, freq, ch, rate: RATES[freq], seconds: (count * 1024) / RATES[freq] };
}

/**
 * フレームの音の大きさの目安。モノラルなら先頭に global_gain（8ビット）があり、実際の音量とよく合う
 * （2026-12-25 に実測：相関 0.84〜0.94。フレームの大きさは 0.64〜0.91）。読めない形なら大きさで代える
 */
function loudness(b, at, size) {
  return b[at] >> 5 === 0 ? ((b[at] & 1) << 7) | (b[at + 1] >> 1) : Math.min(255, size);
}

/** フレーム [from, to) を ADTS にする */
function toAdts(b, info, from, to) {
  let total = 0;
  for (let i = from; i < to; i++) total += info.frames[i][1] + 7;
  const out = new Uint8Array(total);
  let p = 0;
  for (let i = from; i < to; i++) {
    const [at, size] = info.frames[i];
    const len = size + 7;
    out.set([0xff, 0xf1, (1 << 6) | (info.freq << 2) | (info.ch >> 2), ((info.ch & 3) << 6) | (len >> 11), (len >> 3) & 255, ((len & 7) << 5) | 0x1f, 0xfc], p);
    out.set(b.subarray(at, at + size), p + 7);
    p += len;
  }
  return out;
}

/**
 * 分け方の決まり。Whisper は30秒ずつ聞くので、1かたまりを maxSec までに収める。
 * 30秒を少し超えると、残りの短い切れはしから、言っていない文のくり返しを作ることがある（2026-12-25 の比べで確認）。
 */
export const SPLIT_RULE = { minSec: 30, fromSec: 14, maxSec: 28, quietSec: 0.35, quietBy: 30, maxParts: 12 };

/**
 * 長い m4a を、声の切れ目（音の小さい所）で分ける。
 * 短い・読めない・切れ目が無い時は null（今まで通り1本で頼む）。
 * @param {Uint8Array} b
 * @returns {Uint8Array[]|null}
 */
export function splitM4a(b, rule = SPLIT_RULE) {
  const info = readM4a(b);
  if (!info || info.seconds < rule.minSec) return null;
  const fps = info.rate / 1024;
  const F = info.frames;
  const loud = F.map(([at, size]) => loudness(b, at, size));
  const mean = loud.reduce((x, y) => x + y, 0) / loud.length;
  const win = Math.max(2, Math.round(rule.quietSec * fps));
  const cuts = [0];
  while (F.length - cuts[cuts.length - 1] > rule.maxSec * fps && cuts.length < rule.maxParts) {
    const start = cuts[cuts.length - 1];
    let best = 0;
    let low = Infinity;
    for (let i = start + Math.round(rule.fromSec * fps); i + win < Math.min(F.length, start + rule.maxSec * fps); i++) {
      let sum = 0;
      for (let j = 0; j < win; j++) sum += loud[i + j];
      if (sum < low) {
        low = sum;
        best = i + (win >> 1);
      }
    }
    // 話し声の途中しか無い所では切らない（言葉が欠けるため）。その時は全部を1本で頼む
    if (!best || mean - low / win < rule.quietBy) return null;
    cuts.push(best);
  }
  cuts.push(F.length);
  return cuts.length > 2 ? cuts.slice(0, -1).map((c, i) => toAdts(b, info, c, cuts[i + 1])) : null;
}
