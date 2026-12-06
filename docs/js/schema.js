// プロジェクトJSONの検証と旧版の変換（仕様書 第3.3〜3.5章、第6.3章）
// 構造の正本は第3.4章の実例JSON。任意項目は本文で「任意」と明記されたものだけ（qcAcknowledgements、invalidatedAt、invalidatedReason）。
export const CURRENT_SCHEMA = 4;

const S = "string", N = "number", I = "int", B = "boolean";
const seg = { path: S, sizeBytes: I, sha256: S };
const ack3 = { checkId: S, acknowledgedAt: S, note: S, "invalidatedAt?": S, "invalidatedReason?": S };
const ack2 = { checkId: S, acknowledgedAt: S, note: S };
const band = { id: S, text: S, startFrame: I, endFrame: I, position: S, align: S, anchorCutId: S };
function tpl(version) {
  const summary = { type: S, durationFrames: I, backgroundFixed: B, segmentFinal: seg, segmentBase: seg, lines: [S] };
  if (version >= 3) summary.needsRerender = B;
  const cut = {
      id: S, assetId: S, sourceInFrame: I, sourceOutFrame: I, speed: N, segmentFinal: seg, segmentBase: seg,
      segmentDurationFrames: I, trimInFrame: I, trimOutFrame: I, thumbnail: S, tags: [S],
      "telop|null": { text: S, position: S, align: S },
      zoom: { enabled: B, ratePerSec: N, maxScale: N, centerX: N, centerY: N },
      audio: { gainDb: N }, needsRerender: B,
  };
  if (version >= 4) delete cut["telop|null"]; // v1.4 変更14：テロップはカットに置かない
  const t = {
    schemaVersion: I,
    project: {
      id: S, title: S, createdBy: S, createdAt: S, fps: N, canvas: { width: N, height: N }, targetLoudnessLufs: N,
      colorGrade: { brightnessPct: N, contrastPct: N, saturationPct: N, appliedAt: S },
      audioJoin: { method: S, boundaryCrossfade: { enabled: B, durationMs: N } },
    },
    assets: [{ id: S, fileName: S, durationFrames: I, sourceLoudnessLufs: N, silenceRangesFrames: [{ startFrame: I, endFrame: I }] }],
    cuts: [cut],
    summaryScreen: summary,
    "qcAcknowledgements?": [version >= 3 ? ack3 : ack2],
  };
  if (version >= 4) t.telopBands = [band];
  return t;
}
// カットの表示区間（プロジェクト全体のタイムライン座標）
export function cutSpans(cuts) {
  let a = 0; const m = new Map();
  for (const c of cuts) { const d = c.trimOutFrame - c.trimInFrame; m.set(c.id, { start: a, end: a + d }); a += d; }
  return { spans: m, total: a };
}
// v1.4 変更14：帯の検証（終了＞開始、帯同士の重なりなし、カットの範囲内（Q21）、anchorCutId の参照先、固定値、空文なし、ID重複なし）
export function bandErrors(j) {
  const errs = [];
  if (!Array.isArray(j.telopBands) || !Array.isArray(j.cuts)) return errs;
  const { total } = cutSpans(j.cuts);
  const ids = new Set(j.cuts.map(c => c.id)), seen = new Set();
  j.telopBands.forEach((b, i) => {
    const p = `telopBands[${i}]（${b.id}）`;
    if (seen.has(b.id)) errs.push({ kind: "band", path: p, msg: `${p}：帯IDが重複しています` }); seen.add(b.id);
    if (!(b.endFrame > b.startFrame)) errs.push({ kind: "band", path: p, msg: `${p}：endFrame（${b.endFrame}）が startFrame（${b.startFrame}）より大きくありません` });
    if (b.startFrame < 0 || b.endFrame > total) errs.push({ kind: "band", path: p, msg: `${p}：帯（${b.startFrame}〜${b.endFrame}）がカットの範囲（0〜${total}フレーム）の外にあります。まとめ画面には帯を掛けられません` });
    if (!ids.has(b.anchorCutId)) errs.push({ kind: "band", path: p, msg: `${p}：anchorCutId「${b.anchorCutId}」のカットがありません` });
    if (b.position !== "bottom" || b.align !== "left") errs.push({ kind: "band", path: p, msg: `${p}：position は bottom、align は left 固定です（${b.position}／${b.align}）` });
    if (!b.text.trim()) errs.push({ kind: "band", path: p, msg: `${p}：文が空です（空文の帯は存在しません）` });
  });
  const sorted = [...j.telopBands].sort((a, b) => a.startFrame - b.startFrame);
  for (let i = 1; i < sorted.length; i++) if (sorted[i].startFrame < sorted[i - 1].endFrame)
    errs.push({ kind: "band", path: "telopBands", msg: `帯 ${sorted[i - 1].id}（${sorted[i - 1].startFrame}〜${sorted[i - 1].endFrame}）と ${sorted[i].id}（${sorted[i].startFrame}〜${sorted[i].endFrame}）が重なっています` });
  return errs;
}
// schemaVersion 3 → 4（v1.4 変更18、Q22）
function convert3to4(j, now = new Date().toISOString()) {
  const { spans } = cutSpans(j.cuts);
  const bands = []; let n = 0;
  for (const c of j.cuts) {
    if (c.telop) {
      const sp = spans.get(c.id);
      bands.push({ id: `b${String(++n).padStart(2, "0")}`, text: c.telop.text, startFrame: sp.start, endFrame: sp.end, position: "bottom", align: "left", anchorCutId: c.id });
    }
    delete c.telop;
  }
  j.telopBands = bands;
  let inv = 0;
  for (const a of j.qcAcknowledgements || []) if (/^(telop-rate|telop-tag-match)-/.test(a.checkId) && !a.invalidatedAt) {
    a.invalidatedAt = now; a.invalidatedReason = "schemaVersion 4 への変換（テロップ帯モデルへの移行）"; inv++;
  }
  return `schemaVersion 3 → 4：各カットの telop をテロップ帯に変換しました（${bands.length}本：${bands.map(b => `${b.id}←${b.anchorCutId}（${b.startFrame}〜${b.endFrame}）`).join("、") || "なし"}）。カットの telop 項目は削除しました` +
    (inv ? `。カットID形式のテロップの確認済み記録 ${inv}件を失効させました（記録は残します）` : "");
}

function typeOk(v, t) {
  if (t === S) return typeof v === "string";
  if (t === N) return typeof v === "number" && Number.isFinite(v);
  if (t === I) return Number.isInteger(v);
  if (t === B) return typeof v === "boolean";
  return false;
}
const tname = { string: "文字列", number: "数値", int: "整数", boolean: "真偽値" };

function walk(v, t, path, errs) {
  if (Array.isArray(t)) {
    if (!Array.isArray(v)) return errs.push({ kind: "type", path, msg: `${path} は配列である必要があります` });
    v.forEach((x, i) => walk(x, t[0], `${path}[${i}]`, errs));
    return;
  }
  if (typeof t === "object") {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return errs.push({ kind: "type", path, msg: `${path} はオブジェクトである必要があります` });
    const keys = new Map(Object.keys(t).map(k => [k.replace(/[?]$|\|null$/, ""), k]));
    for (const [name, spec] of keys) {
      const optional = spec.endsWith("?"), nullable = spec.endsWith("|null");
      const p = path ? `${path}.${name}` : name;
      if (!(name in v)) { if (!optional) errs.push({ kind: "missing", path: p, msg: `必須項目がありません：${p}` }); continue; }
      if (nullable && v[name] === null) continue;
      walk(v[name], t[spec], p, errs);
    }
    for (const k of Object.keys(v)) if (!keys.has(k)) {
      const p = path ? `${path}.${k}` : k;
      errs.push({ kind: "unknown", path: p, msg: `未知の項目があります：${p}` });
    }
    return;
  }
  if (!typeOk(v, t)) errs.push({ kind: "type", path, msg: `${path} の型が違います（${tname[t]}であるべき値：${JSON.stringify(v)}）` });
}

// 第3.3章：trimInFrame と trimOutFrame は 0以上 segmentDurationFrames 以下
function ranges(j, errs) {
  (j.cuts || []).forEach((c, i) => {
    if (!c || !Number.isInteger(c.segmentDurationFrames)) return;
    for (const k of ["trimInFrame", "trimOutFrame"]) {
      if (Number.isInteger(c[k]) && (c[k] < 0 || c[k] > c.segmentDurationFrames))
        errs.push({ kind: "range", path: `cuts[${i}].${k}`, msg: `cuts[${i}]（${c.id}）の ${k}=${c[k]} が範囲外です（0〜${c.segmentDurationFrames}）` });
    }
  });
}

/**
 * 読み込み：検証→（旧版なら）変換。
 * 戻り値 { ok, version, errors[], conversions[], project }。ok=false の場合は読み込みを止める（第3.5章）。
 */
export function loadProjectJson(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { return { ok: false, errors: [{ kind: "parse", path: "", msg: `JSONとして読めません：${e.message}` }], conversions: [] }; }
  if (j === null || typeof j !== "object" || Array.isArray(j)) return { ok: false, errors: [{ kind: "type", path: "", msg: "JSONの最上位がオブジェクトではありません" }], conversions: [] };
  const v = j.schemaVersion;
  if (!Number.isInteger(v)) return { ok: false, errors: [{ kind: "missing", path: "schemaVersion", msg: "schemaVersion（整数）がありません" }], conversions: [] };
  if (v > CURRENT_SCHEMA) return { ok: false, version: v, rejected: true, conversions: [],
    errors: [{ kind: "version", path: "schemaVersion", msg: `schemaVersion ${v} は、このアプリ（schemaVersion ${CURRENT_SCHEMA} まで対応）より新しい版です。読み込みを中止しました。アプリを新しい版に更新するまで開けません。` }] };
  // Q10の回答：v1形式は読み込みを拒否する（v2で必須の項目を推測で補わない）
  if (v === 1) return { ok: false, version: 1, rejected: true, conversions: [],
    errors: [{ kind: "version", path: "schemaVersion", msg: "schemaVersion 1（v1形式）は読み込めません。v1形式には、現行形式で必須の項目（まとめ画面の segmentBase、尺、無音区間、元素材のIN/OUT、audioJoin など）がなく、推測で補うことはしません。受け渡しZIPを現行形式で作り直してください。" }] };
  if (v < 2) return { ok: false, version: v, errors: [{ kind: "version", path: "schemaVersion", msg: `schemaVersion ${v} は対応範囲外です（対応：2〜${CURRENT_SCHEMA}）` }], conversions: [] };
  const errors = [];
  walk(j, tpl(v), "", errors);
  ranges(j, errors);
  if (errors.length) return { ok: false, version: v, errors, conversions: [] };
  const conversions = [];
  if (v === 2) {
    j.summaryScreen.needsRerender = false;
    conversions.push("schemaVersion 2 → 3：summaryScreen に needsRerender（初期値 false）を補いました。それ以外の項目は変更していません");
    j.schemaVersion = 3;
  }
  if (j.schemaVersion === 3) { conversions.push(convert3to4(j)); j.schemaVersion = 4; }
  const be = bandErrors(j);
  if (be.length) return { ok: false, version: v, errors: be, conversions: [] };
  if (!j.qcAcknowledgements) j.qcAcknowledgements = [];
  return { ok: true, version: v, errors: [], conversions, project: j, originalVersion: v };
}

// 保存は常に現行版で書く（第3.3章）。qcAcknowledgements は任意項目だが、常に配列で書き出す
export function serializeProject(p) {
  const out = structuredClone(p);
  out.schemaVersion = CURRENT_SCHEMA;
  return JSON.stringify(out, null, 2);
}
