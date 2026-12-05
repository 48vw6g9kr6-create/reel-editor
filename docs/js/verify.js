// セグメントの照合（仕様書 第6.1章）
// 照合1：MP4構造から読める項目を固定表（第3.2章）と照合
// 照合2：avcC のバイト列が全セグメントで完全一致
// 照合3：x264 SEI のオプション比較（threads、lookahead_threads、エンコーダ版の表記を除外）＋ keyint=30 keyint_min=16 scenecut=0 crf=20.0
import { mp4info, hex } from "./mp4.js";

export const FIXED = {
  codec: "avc1", profileIdc: 100, levelIdc: 42, chromaFormatIdc: 1, bitDepth: 8, width: 1080, height: 1920,
  fps: 30, gop: 30, timescale: 15360, audioCodec: "mp4a", audioObjectType: 2, sampleRate: 48000, channels: 2,
};
export const SEI_EXCLUDED = ["threads", "lookahead_threads"];
export const SEI_FIXED = { keyint: "30", keyint_min: "16", scenecut: "0", crf: "20.0" };
const IDENTITY = [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824];

export function analyze(u8) {
  const info = mp4info(u8);
  const v = info.tracks.find(t => t.type === "video");
  const a = info.tracks.find(t => t.type === "audio");
  return { info, v, a };
}

// 照合1。戻り値：不一致の理由（日本語）の配列
export function check1({ v, a }) {
  const r = [];
  if (!v) return ["映像トラックがありません"];
  if (v.codec !== FIXED.codec) r.push(`映像コーデック：${v.codec}（固定表：H.264 avc1）`);
  const c = v.avcC;
  if (!c) r.push("avcC がありません");
  else {
    if (c.profileIdc !== FIXED.profileIdc) r.push(`プロファイル：${c.profileIdc}（固定表：High=100）`);
    if (c.levelIdc !== FIXED.levelIdc) r.push(`レベル：${c.levelIdc / 10}（固定表：4.2）`);
    if (c.chromaFormatIdc !== FIXED.chromaFormatIdc || c.bitDepthLuma !== FIXED.bitDepth || c.bitDepthChroma !== FIXED.bitDepth)
      r.push(`ピクセルフォーマット：chroma_format_idc=${c.chromaFormatIdc} bit_depth=${c.bitDepthLuma}/${c.bitDepthChroma}（固定表：yuv420p＝1、8bit）`);
  }
  if (v.width !== FIXED.width || v.height !== FIXED.height) r.push(`解像度：${v.width}x${v.height}（固定表：1080x1920）`);
  if (!v.cfr) r.push(`フレームレート：CFRではありません（stts の間隔が${Object.keys(v.sttsDeltas || {}).length}種類）`);
  else if (Math.abs(v.fps - FIXED.fps) > 1e-9) r.push(`フレームレート：${v.fps}fps（固定表：30fps）`);
  if (v.timescale !== FIXED.timescale) r.push(`video_track_timescale：${v.timescale}（固定表：15360）`);
  if (!v.syncSamples || v.syncSamples[0] !== 1) r.push("GOP：先頭フレームがキーフレームではありません");
  else if (v.gopIntervals.some(g => g !== FIXED.gop)) r.push(`GOP：キーフレーム間隔 ${[...new Set(v.gopIntervals)].join(",")}（固定表：30）`);
  if (!a) r.push("音声トラックがありません");
  else {
    if (a.codec !== FIXED.audioCodec || a.esds?.audioObjectType !== FIXED.audioObjectType) r.push(`音声コーデック：${a.codec} AOT=${a.esds?.audioObjectType}（固定表：AAC-LC）`);
    const sr = a.esds?.ascSampleRate ?? a.sampleRate;
    if (sr !== FIXED.sampleRate) r.push(`音声サンプルレート：${sr}Hz（固定表：48kHz）`);
    const ch = a.esds?.channelConfiguration ?? a.channels;
    if (ch !== FIXED.channels) r.push(`音声チャンネル：${ch}（固定表：ステレオ）`);
  }
  return r;
}

export const seiKey = (v) => {
  const o = v?.x264Parsed?.options; if (!o) return null;
  return Object.keys(o).filter(k => !SEI_EXCLUDED.includes(k)).sort().map(k => `${k}=${o[k]}`).join(" ");
};
export const avcKey = (v) => v?.avcC ? hex(v.avcC.raw) : null;

// 照合3のうち、固定表どおりであることの確認
export function check3Fixed(v) {
  const o = v?.x264Parsed?.options;
  if (!o) return ["x264のSEI（オプション文字列）が読み取れません"];
  return Object.entries(SEI_FIXED).filter(([k, val]) => o[k] !== val).map(([k, val]) => `x264 SEI：${k}=${o[k] ?? "なし"}（固定表：${val}）`);
}

const majority = (keys) => {
  const cnt = new Map(); for (const k of keys) if (k != null) cnt.set(k, (cnt.get(k) || 0) + 1);
  let best = null, n = -1; for (const [k, c] of cnt) if (c > n) { best = k; n = c; }
  return best;
};

/**
 * 全セグメントの照合。items: [{ ref, an }]（an は analyze の結果）
 * 戻り値：{ byRef: Map(ref -> 理由配列), reference: { avc, sei } }
 */
export function checkAll(items) {
  const reference = { avc: majority(items.map(x => avcKey(x.an.v))), sei: majority(items.map(x => seiKey(x.an.v))) };
  const byRef = new Map();
  for (const { ref, an } of items) byRef.set(ref, checkOne(an, reference));
  return { byRef, reference };
}

export function checkOne(an, reference) {
  const reasons = [...check1(an)];
  if (an.v) {
    const ak = avcKey(an.v);
    if (!ak) reasons.push("照合2：avcC がありません");
    else if (reference.avc && ak !== reference.avc) reasons.push("照合2：avcC（SPS/PPS）のバイト列が他のセグメントと一致しません");
    reasons.push(...check3Fixed(an.v));
    const sk = seiKey(an.v);
    if (sk && reference.sei && sk !== reference.sei) {
      const o = an.v.x264Parsed.options, ref = Object.fromEntries(reference.sei.split(" ").map(s => s.split("=")));
      const diff = [...new Set([...Object.keys(o), ...Object.keys(ref)])].filter(k => !SEI_EXCLUDED.includes(k) && o[k] !== ref[k]);
      reasons.push(`照合3：x264 SEI が他のセグメントと一致しません（${diff.map(k => `${k}=${o[k] ?? "なし"}／他=${ref[k] ?? "なし"}`).join("、")}）`);
    }
  }
  return reasons;
}

// 第6.1章：表示向きとピクセル向きの一致（tkhd の行列が単位行列であること）
export const rotationOk = (v) => !v?.matrix || v.matrix.every((x, i) => x === IDENTITY[i]);

export async function sha256hex(u8) {
  const d = await crypto.subtle.digest("SHA-256", u8);
  return hex(new Uint8Array(d));
}
