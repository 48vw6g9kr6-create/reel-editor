// プロジェクトJSONの検証と旧版の変換（仕様書 第3.3〜3.5章、第6.3章）
// 構造の正本は第3.4章の実例JSON。任意項目は本文で「任意」と明記されたものだけ（qcAcknowledgements、invalidatedAt、invalidatedReason）。
export const CURRENT_SCHEMA = 3;

const S = "string", N = "number", I = "int", B = "boolean";
const seg = { path: S, sizeBytes: I, sha256: S };
const ack3 = { checkId: S, acknowledgedAt: S, note: S, "invalidatedAt?": S, "invalidatedReason?": S };
const ack2 = { checkId: S, acknowledgedAt: S, note: S };
function tpl(version) {
  const summary = { type: S, durationFrames: I, backgroundFixed: B, segmentFinal: seg, segmentBase: seg, lines: [S] };
  if (version >= 3) summary.needsRerender = B;
  return {
    schemaVersion: I,
    project: {
      id: S, title: S, createdBy: S, createdAt: S, fps: N, canvas: { width: N, height: N }, targetLoudnessLufs: N,
      colorGrade: { brightnessPct: N, contrastPct: N, saturationPct: N, appliedAt: S },
      audioJoin: { method: S, boundaryCrossfade: { enabled: B, durationMs: N } },
    },
    assets: [{ id: S, fileName: S, durationFrames: I, sourceLoudnessLufs: N, silenceRangesFrames: [{ startFrame: I, endFrame: I }] }],
    cuts: [{
      id: S, assetId: S, sourceInFrame: I, sourceOutFrame: I, speed: N, segmentFinal: seg, segmentBase: seg,
      segmentDurationFrames: I, trimInFrame: I, trimOutFrame: I, thumbnail: S, tags: [S],
      "telop|null": { text: S, position: S, align: S },
      zoom: { enabled: B, ratePerSec: N, maxScale: N, centerX: N, centerY: N },
      audio: { gainDb: N }, needsRerender: B,
    }],
    summaryScreen: summary,
    "qcAcknowledgements?": [version >= 3 ? ack3 : ack2],
  };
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
  if (v === 1) return { ok: false, version: 1, pendingSpec: true, conversions: [],
    errors: [{ kind: "pending", path: "schemaVersion", msg: "schemaVersion 1（v1形式）の変換は、仕様確認待ちのため未実装です。v1形式には、v2形式で必須の項目（summaryScreen.segmentBase、assets の durationFrames と silenceRangesFrames、cuts の sourceInFrame と sourceOutFrame、summaryScreen.durationFrames、project.audioJoin）の変換規定がありません。" }] };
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
  if (!j.qcAcknowledgements) j.qcAcknowledgements = [];
  return { ok: true, version: v, errors: [], conversions, project: j, originalVersion: v };
}

// 保存は常に現行版で書く（第3.3章）。qcAcknowledgements は任意項目だが、常に配列で書き出す
export function serializeProject(p) {
  const out = structuredClone(p);
  out.schemaVersion = CURRENT_SCHEMA;
  return JSON.stringify(out, null, 2);
}
