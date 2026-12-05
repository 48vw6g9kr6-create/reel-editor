// 自動検品（仕様書 第7章）と確認済み記録（第3.3章）
// 状態：fail（ハード失敗）／warn（警告）／pass／pending（判定基準が仕様で未定義のため未実施。納品完了をブロックする）
export const HARD_IDS = ["head-black-frame", "profile-mismatch", "duration-mismatch", "av-sync-drift", "segment-param-mismatch", "segment-missing"];
export const WARN_IDS = ["still-cut", "silence-range", "loudness", "telop-rate", "telop-tag-match", "zoom-range", "speed-range", "color-grade", "total-duration"];
export const LABEL = {
  "head-black-frame": "先頭黒フレーム", "profile-mismatch": "仕様外れ", "duration-mismatch": "尺の不一致", "av-sync-drift": "音声と映像の尺の差",
  "segment-param-mismatch": "セグメントのパラメータ不一致", "segment-missing": "セグメント欠落・未リンク",
  "still-cut": "静止カット", "silence-range": "無音区間", loudness: "音量", "telop-rate": "テロップの文字数密度", "telop-tag-match": "テロップと映像の一致",
  "zoom-range": "ズーム量と中心", "speed-range": "速度変更の範囲", "color-grade": "色味設定", "total-duration": "総尺とカット数",
};
export const ZOOM_MAX = 1.06;
export const fmtMs = (f) => Math.round(f * 1000 / 30);
export const charCount = (s) => Array.from(s).length; // コードポイント単位（サロゲートペアは1文字）
export const displayFrames = (c) => c.trimOutFrame - c.trimInFrame;
export const telopRate = (c) => c.telop ? charCount(c.telop.text) / (displayFrames(c) / 30) : 0;
export const totalScale = (rate, frames) => 1 + rate * frames / 30;

// 確認済み記録：有効（invalidatedAt を持たない）な記録があるか
export const isAcked = (acks, checkId) => acks.some(a => a.checkId === checkId && !a.invalidatedAt);

// 失効（第3.3章）。失効した記録は削除せず invalidatedAt と invalidatedReason を付ける
export function invalidate(acks, pred, reason, now = new Date().toISOString()) {
  let n = 0;
  for (const a of acks) if (!a.invalidatedAt && pred(a.checkId)) { a.invalidatedAt = now; a.invalidatedReason = reason; n++; }
  return n;
}
export const INVALIDATE_ON = {
  telop: ["telop-rate", "telop-tag-match"],
  trim: ["telop-rate", "telop-tag-match", "zoom-range", "still-cut"],
  zoom: ["zoom-range", "still-cut"],
};
export function invalidateCut(acks, cutId, kind) {
  const ids = INVALIDATE_ON[kind].map(x => `${x}-${cutId}`);
  const reason = { telop: "テロップ文の修正", trim: "トリムの変更", zoom: "ズームの変更" }[kind];
  return invalidate(acks, (id) => ids.includes(id), `${reason}（カット ${cutId}）`);
}
export function invalidateOnExport(acks) {
  return invalidate(acks, (id) => id === "loudness" || id === "total-duration" || /^silence-range-f\d+$/.test(id), "書き出しの再実行");
}

/** 書き出し前に分かるブロック要因（第6章、第7.2章）。戻り値：理由の配列（空なら書き出し可） */
export function exportBlockers(state) {
  const r = [];
  if (!state.project.cuts.length) r.push("カットが0件のため書き出せません");
  for (const it of allItems(state)) {
    const link = state.links[it.id];
    if (!link || link.missing) r.push(`セグメント欠落・未リンク：${it.label}（${link?.missingWhat ?? "未リンク"}）`);
    else if (link.paramReasons?.length) r.push(`セグメントのパラメータ不一致：${it.label}（${link.paramReasons.join("／")}）`);
  }
  for (const c of state.project.cuts) {
    if (c.needsRerender) r.push(`再レンダリングが必要です：${c.id}（テロップ・ズームの焼き込みは仕様確認待ちのため未実装）`);
    if (c.audio.gainDb !== 0) r.push(`audio.gainDb=${c.audio.gainDb}：${c.id}（gainDb の適用方法は仕様確認待ちのため未実装）`);
  }
  if (state.project.summaryScreen.needsRerender) r.push("再レンダリングが必要です：まとめ画面（文面の焼き込みは仕様確認待ちのため未実装）");
  return r;
}
export function allItems(state) {
  return [...state.project.cuts.map(c => ({ id: c.id, label: c.id, cut: c })), { id: "summary", label: "まとめ画面（summary）", summary: true }];
}

/** 書き出し後の検品リストを作る。ex：書き出し結果、state：現在の状態 */
export function buildQc(state, ex) {
  const p = state.project, items = [];
  const add = (o) => items.push(o);
  const expectedFrames = p.cuts.reduce((s, c) => s + displayFrames(c), 0) + p.summaryScreen.durationFrames;
  const expectedMs = expectedFrames * 1000 / 30;
  const v = ex.info.tracks.find(t => t.type === "video"), a = ex.info.tracks.find(t => t.type === "audio");

  // ---- ハード失敗（第7.2章）----
  add({ id: "head-black-frame", checkId: "head-black-frame", hard: true, status: "pending",
    detail: "判定に使う「数フレーム」の枚数と、黒とみなす平均輝度のしきい値が仕様書で定義されていないため、未実施です（仕様確認待ち）" });
  const prof = [];
  if (!v) prof.push("映像トラックがありません");
  else {
    if (v.width !== 1080 || v.height !== 1920) prof.push(`解像度 ${v.width}x${v.height}`);
    if (!v.cfr || Math.abs(v.fps - 30) > 1e-9) prof.push(`フレームレート ${v.fps ?? "可変"}`);
    if (v.codec !== "avc1" || v.avcC?.profileIdc !== 100 || v.avcC?.levelIdc !== 42) prof.push(`映像 ${v.codec} profile=${v.avcC?.profileIdc} level=${v.avcC?.levelIdc}`);
  }
  if (!a) prof.push("音声トラックがありません");
  else {
    if (a.codec !== "mp4a" || a.esds?.audioObjectType !== 2) prof.push(`音声コーデック ${a.codec} AOT=${a.esds?.audioObjectType}`);
    if ((a.esds?.ascSampleRate ?? a.sampleRate) !== 48000) prof.push(`サンプルレート ${a.esds?.ascSampleRate ?? a.sampleRate}`);
    if ((a.esds?.channelConfiguration ?? a.channels) !== 2) prof.push(`チャンネル ${a.esds?.channelConfiguration ?? a.channels}`);
  }
  if (!ex.info.hasMoov || !ex.info.hasMdat) prof.push("MP4として不完全です");
  add({ id: "profile-mismatch", checkId: "profile-mismatch", hard: true, status: prof.length ? "fail" : "pass",
    detail: prof.length ? `プロファイルと一致しません：${prof.join("、")}` : `1080x1920、30fps CFR、H.264 High@4.2、AAC-LC 48kHz ステレオ、MP4（一致）` });
  const vMs = v ? v.durationMs : 0;
  const dErr = vMs - expectedMs;
  add({ id: "duration-mismatch", checkId: "duration-mismatch", hard: true, status: Math.abs(dErr) > 500 ? "fail" : "pending",
    detail: `総尺 ${(vMs / 1000).toFixed(3)}秒／想定 ${(expectedMs / 1000).toFixed(3)}秒（差 ${(dErr / 1000).toFixed(3)}秒、基準0.5秒以内）。` +
      (Math.abs(dErr) > 500 ? "" : "尺は基準内です。ただし「ファイルサイズの異常な小ささ」の判定基準が仕様書で定義されていないため、この項目は未完了です（仕様確認待ち）") +
      ` ファイルサイズ ${ex.bytes.toLocaleString()} バイト` });
  const diff = ex.audioDecodedMs - vMs;
  add({ id: "av-sync-drift", checkId: "av-sync-drift", hard: true, status: Math.abs(diff) > 33 ? "fail" : "pass",
    detail: `デコード後の音声実長 ${ex.audioDecodedMs.toFixed(1)}ms − 映像尺 ${vMs.toFixed(1)}ms ＝ ${diff >= 0 ? "+" : ""}${diff.toFixed(1)}ms（基準：33ms以内）` });
  // 書き出し前のブロック要因（ここまで来た場合は0件のはず）
  for (const it of allItems(state)) {
    const link = state.links[it.id];
    if (!link || link.missing) add({ id: "segment-missing", checkId: `segment-missing-${it.id}`, hard: true, status: "fail", detail: `${it.label}：${link?.missingWhat ?? "未リンク"}` });
    else if (link.paramReasons?.length) add({ id: "segment-param-mismatch", checkId: `segment-param-mismatch-${it.id}`, hard: true, status: "fail", detail: `${it.label}：${link.paramReasons.join("／")}` });
  }
  for (const t of ex.trimChecks || []) if (t.reasons.length)
    add({ id: "segment-param-mismatch", checkId: `segment-param-mismatch-${t.cutId}`, hard: true, status: "fail",
      detail: `${t.cutId}：アプリ内の再エンコード結果が固定表と一致しません（${t.reasons.join("／")}）` });
  if (!items.some(x => x.id === "segment-missing")) add({ id: "segment-missing", checkId: "segment-missing", hard: true, status: "pass", detail: "全カットとまとめ画面のセグメントがリンク済みです" });
  if (!items.some(x => x.id === "segment-param-mismatch")) add({ id: "segment-param-mismatch", checkId: "segment-param-mismatch", hard: true, status: "pass",
    detail: `照合1〜3で全セグメントが一致しました${ex.trimChecks?.length ? `（トリム再エンコード ${ex.trimChecks.length}本も一致）` : ""}` });

  // ---- 警告（第7.3章）----
  add({ id: "still-cut", checkId: "still-cut", status: "pending",
    detail: "「差分量」の計算方法と、固定画とみなすしきい値が仕様書で定義されていないため、未実施です（仕様確認待ち）" });
  const durS = vMs / 1000;
  let nSil = 0;
  for (const s of ex.silences) {
    const startF = Math.floor(s.start * 30 + 1e-6);
    const end = s.toEnd ? durS : s.end;
    nSil++;
    add({ id: "silence-range", checkId: `silence-range-f${startF}`, status: "warn", jumpFrame: startF,
      detail: `${s.start.toFixed(2)}秒〜${end.toFixed(2)}秒（${(end - s.start).toFixed(2)}秒間）が-40dB以下です（基準：-40dB以下が0.5秒以上）。開始フレーム ${startF}` });
  }
  if (!nSil) add({ id: "silence-range", checkId: "silence-range", status: "pass", detail: "-40dB以下が0.5秒以上続く区間はありません" });
  const lufs = ex.integratedLufs;
  add({ id: "loudness", checkId: "loudness", status: Math.abs(lufs + 16) > 1 ? "warn" : "pass",
    detail: `統合ラウドネス ${lufs.toFixed(2)} LUFS（基準：-16 ±1 LUFS。書き出し原本で測定）` });
  for (const c of p.cuts) {
    if (!c.telop) continue;
    const n = charCount(c.telop.text), sec = displayFrames(c) / 30, rate = n / sec;
    add({ id: "telop-rate", checkId: `telop-rate-${c.id}`, cutId: c.id, status: rate > 14 ? "warn" : "pass",
      detail: `${c.id}：${n}文字 ÷ ${sec.toFixed(2)}秒 ＝ ${rate.toFixed(1)}文字/秒（基準：14文字/秒以下）` });
  }
  add({ id: "telop-rate", checkId: "telop-rate", status: "pending",
    detail: "表示秒数の目安（1文1.4〜2.2秒）の判定は、「1文」の区切り方が仕様書で定義されていないため未実施です（仕様確認待ち）。文字数密度（14文字/秒）は上記のとおり判定済みです" });
  add({ id: "telop-tag-match", checkId: "telop-tag-match", status: "pending",
    detail: "テロップ文から食材名・動作語を取り出す方法と「明らかな不一致」の基準が仕様書で定義されていないため、未実施です（仕様確認待ち）" });
  for (const c of p.cuts) {
    if (!c.zoom.enabled) continue;
    const s = totalScale(c.zoom.ratePerSec, displayFrames(c));
    add({ id: "zoom-range", checkId: `zoom-range-${c.id}`, cutId: c.id, status: s > ZOOM_MAX + 1e-9 ? "warn" : "pass",
      detail: `${c.id}：ズーム ${(c.zoom.ratePerSec * 100).toFixed(1)}%/秒、総倍率 ${s.toFixed(4)}（上限 ${ZOOM_MAX}）、中心 (${c.zoom.centerX.toFixed(2)}, ${c.zoom.centerY.toFixed(2)})` });
  }
  add({ id: "zoom-range", checkId: "zoom-range", status: "pending",
    detail: "中心の「フレームアウト」の判定方法（ズーム後の表示範囲の扱い）と、「毎秒2パーセント程度」の許容幅が仕様書で定義されていないため、総倍率の上限以外は未実施です（仕様確認待ち）" });
  for (const c of p.cuts) if (c.speed > 1.5)
    add({ id: "speed-range", checkId: `speed-range-${c.id}`, cutId: c.id, status: "warn", detail: `${c.id}：速度 ${c.speed}倍（1.5倍超。指定済みか確認してください）` });
  if (!p.cuts.some(c => c.speed > 1.5)) add({ id: "speed-range", checkId: "speed-range", status: "pass", detail: `全カット1.5倍以下（最大 ${Math.max(...p.cuts.map(c => c.speed))}倍）` });
  const cg = p.project.colorGrade;
  const cgOk = cg.brightnessPct === 20 && cg.contrastPct === 20 && cg.saturationPct === 20 && cg.appliedAt === "segment";
  add({ id: "color-grade", checkId: "color-grade", status: cgOk ? "pass" : "warn",
    detail: `明るさ ${cg.brightnessPct}%、コントラスト ${cg.contrastPct}%、飽和度 ${cg.saturationPct}%、appliedAt=${cg.appliedAt}（基準：各+20%、セグメントに適用済み）。照合はJSONの値のみで、画素への適用は検証しません` });
  add({ id: "total-duration", checkId: "total-duration", status: durS < 30 || durS > 35 ? "warn" : "pass",
    detail: `書き出し実測 ${durS.toFixed(2)}秒／想定 ${(expectedMs / 1000).toFixed(2)}秒、カット数 ${p.cuts.length}＋まとめ画面（目安：30〜35秒）` });
  return items;
}

export function deliverable(items, acks) {
  const hardFail = items.filter(x => x.hard && x.status === "fail");
  const pending = items.filter(x => x.status === "pending");
  const unacked = items.filter(x => !x.hard && x.status === "warn" && !isAcked(acks, x.checkId));
  return { ok: !hardFail.length && !pending.length && !unacked.length, hardFail, pending, unacked };
}
