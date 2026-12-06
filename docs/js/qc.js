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
// 判定基準（v1.2確認事項 Q4〜Q9の回答。仕様追記案 第7章）
export const BLACK_HEAD_FRAMES = 15, BLACK_YAVG_MAX = 24;          // Q4：先頭15フレームのいずれかの平均輝度が24以下
export const SIZE_MIN_RATIO = 0.5;                                  // Q5：使ったセグメント合計の50%未満は異常
export const STILL_DIFF_MAX = 1.0, STILL_MIN_SEC = 2.5;              // Q6：始点・中央・終点の差分平均がすべて1.0未満、かつ表示2.5秒超
export const TELOP_SEC_MIN = 1.4, TELOP_SEC_MAX = 2.2;               // Q7：テロップ1件＝1文
export const ZOOM_RATE_MIN = 0.01, ZOOM_RATE_MAX = 0.03;             // Q9：毎秒1〜3%
export const ZOOM_SHIFT_WARN = 0.1;                                  // Q17：中心のずれ量（X・Yの大きい方）が0.1以上で警告
// テロップの焼き込み（Q1・Q16）：IPA明朝72px、左端64、黒縁5。自動改行はしない。右端（1080）を越える行は「はみ出し」
export const TELOP_FONT_PX = 72, TELOP_X = 64, TELOP_BORDER = 5;
export const TELOP_MAX_W = 1080 - TELOP_X - TELOP_BORDER;
/** ズーム中心の実効値（第4章 操作5、Q9）：表示範囲が画面外に出ないようにクランプされた後の中心 */
export function zoomCenterShift(zoom, scale) {
  const h = 1 / (2 * scale), cl = (v) => Math.min(1 - h, Math.max(h, v));
  const ex = cl(zoom.centerX), ey = cl(zoom.centerY);
  const shift = Math.max(Math.abs(ex - zoom.centerX), Math.abs(ey - zoom.centerY));
  return { ex, ey, shift, shifted: shift >= ZOOM_SHIFT_WARN - 1e-9 };
}
/** 縮小輝度画像2枚の差分平均（0〜255） */
export function meanAbsDiff(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }
/** 静止カット判定の対象（Q6）：ズームが動いているカットは「動きあり」として対象外。まとめ画面は対象外 */
export const stillTarget = (c) => displayFrames(c) / 30 > STILL_MIN_SEC && !(c.zoom.enabled && c.zoom.ratePerSec > 0);
export const fmtMs = (f) => Math.round(f * 1000 / 30);
export const charCount = (s) => Array.from(s.replace(/\r?\n/g, "")).length; // コードポイント単位（サロゲートペアは1文字）。改行（Q16）は数えない
export const displayFrames = (c) => c.trimOutFrame - c.trimInFrame;
// v1.4 変更17：テロップの判定は帯基準（帯の表示秒数＝(endFrame−startFrame)÷30。カットの尺は使わない）
export const bandFrames = (b) => b.endFrame - b.startFrame;
export const telopRate = (b) => charCount(b.text) / (bandFrames(b) / 30);
export const BAND_SHORT = 42; // 1.4秒未満は警告色（v1.4 変更15）
export const bandWarn = (b) => telopRate(b) > 14 || bandFrames(b) < BAND_SHORT;
// 帯が重なるカット（1フレームでも重なれば対象）
export function cutsUnder(cuts, b) {
  let a = 0; const out = [];
  for (const c of cuts) { const d = displayFrames(c); if (b.startFrame < a + d && b.endFrame > a) out.push({ cut: c, start: a, end: a + d }); a += d; }
  return out;
}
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
  trim: ["zoom-range", "still-cut"],
  zoom: ["zoom-range", "still-cut"],
};
export function invalidateCut(acks, cutId, kind) {
  const ids = INVALIDATE_ON[kind].map(x => `${x}-${cutId}`);
  const reason = { trim: "トリムの変更", zoom: "ズームの変更" }[kind];
  return invalidate(acks, (id) => ids.includes(id), `${reason}（カット ${cutId}）`);
}
// 帯に紐づく記録（telop-rate、telop-tag-match）の失効。kind：text（文の修正）／move（移動）／resize（伸縮）／add（追加）／delete（削除）。delete の理由は「帯の削除」（変更19）
export function invalidateBand(acks, bandId, kind) {
  const ids = [`telop-rate-${bandId}`, `telop-tag-match-${bandId}`];
  const reason = { text: "テロップ文の修正", move: "帯の移動", resize: "帯の伸縮", add: "帯の追加", delete: "帯の削除" }[kind];
  return invalidate(acks, (id) => ids.includes(id), kind === "delete" ? reason : `${reason}（帯 ${bandId}）`);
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
  // 再レンダリング結果の照合1〜3で不一致になったもの（第6.1章 変更13）
  for (const [id, rr] of Object.entries(state.renders || {})) if (rr.reasons?.length && rr.key === state.renderKey?.(id))
    r.push(`アプリ内の再エンコード結果が固定表と一致しません：${id}（${rr.reasons.join("／")}）`);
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
  {
    const y = ex.headYavg || [];
    const bad = y.map((v, i) => [i, v]).filter(([, v]) => v <= BLACK_YAVG_MAX);
    const st = y.length < BLACK_HEAD_FRAMES ? "fail" : bad.length ? "fail" : "pass";
    add({ id: "head-black-frame", checkId: "head-black-frame", hard: true, status: st, jumpFrame: bad.length ? bad[0][0] : undefined,
      detail: y.length < BLACK_HEAD_FRAMES ? `先頭${BLACK_HEAD_FRAMES}フレームの輝度を${y.length}フレーム分しか測れませんでした` :
        `先頭${BLACK_HEAD_FRAMES}フレームの平均輝度 最小 ${Math.min(...y).toFixed(1)}（基準：すべて${BLACK_YAVG_MAX}より大きいこと）` +
        (bad.length ? `。黒とみなすフレーム：${bad.map(([i, v]) => `${i}（${v.toFixed(1)}）`).join("、")}` : "") });
  }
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
  const sizeMin = (ex.usedSegmentBytes || 0) * SIZE_MIN_RATIO;
  const sizeBad = ex.bytes < sizeMin;
  add({ id: "duration-mismatch", checkId: "duration-mismatch", hard: true, status: Math.abs(dErr) > 500 || sizeBad ? "fail" : "pass",
    detail: `総尺 ${(vMs / 1000).toFixed(3)}秒／想定 ${(expectedMs / 1000).toFixed(3)}秒（差 ${(dErr / 1000).toFixed(3)}秒、基準0.5秒以内）。` +
      `ファイルサイズ ${ex.bytes.toLocaleString()} バイト／連結に使ったセグメントの合計 ${(ex.usedSegmentBytes || 0).toLocaleString()} バイト（基準：合計の${SIZE_MIN_RATIO * 100}%以上）` +
      (sizeBad ? "。ファイルサイズが異常に小さいです" : "") });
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
  {
    let acc = 0, nStill = 0, nTarget = 0;
    for (const c of p.cuts) {
      const d = displayFrames(c), f0 = acc, fm = acc + Math.floor(d / 2), f1 = acc + d - 1; acc += d;
      if (!stillTarget(c)) continue;
      nTarget++;
      const g = ex.grabs, a = g?.get(f0), m = g?.get(fm), b = g?.get(f1);
      if (!a || !m || !b) { add({ id: "still-cut", checkId: `still-cut-${c.id}`, cutId: c.id, status: "warn", jumpFrame: f0, detail: `${c.id}：判定用のフレームを取り出せませんでした（目視で確認してください）` }); nStill++; continue; }
      const ds = [meanAbsDiff(a, m), meanAbsDiff(m, b), meanAbsDiff(a, b)];
      const still = ds.every(x => x < STILL_DIFF_MAX);
      if (still) nStill++;
      add({ id: "still-cut", checkId: `still-cut-${c.id}`, cutId: c.id, status: still ? "warn" : "pass", jumpFrame: still ? f0 : undefined,
        detail: `${c.id}：表示 ${(d / 30).toFixed(2)}秒、始点・中央・終点の差分平均 ${ds.map(x => x.toFixed(2)).join("／")}（基準：すべて${STILL_DIFF_MAX}未満かつ表示${STILL_MIN_SEC}秒超で警告）` });
    }
    if (!nTarget) add({ id: "still-cut", checkId: "still-cut", status: "pass", detail: `対象カットなし（表示${STILL_MIN_SEC}秒超で、ズームのないカットが対象。まとめ画面は対象外）` });
  }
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
  const bands = [...(p.telopBands || [])].sort((a, b) => a.startFrame - b.startFrame);
  for (const b of bands) {
    const n = charCount(b.text), sec = bandFrames(b) / 30, rate = n / sec;
    const why = [];
    if (rate > 14) why.push("14文字/秒を超えています");
    if (sec < TELOP_SEC_MIN - 1e-9 || sec > TELOP_SEC_MAX + 1e-9) why.push(`帯の表示秒数が目安（${TELOP_SEC_MIN}〜${TELOP_SEC_MAX}秒）の外です`);
    add({ id: "telop-rate", checkId: `telop-rate-${b.id}`, bandId: b.id, status: why.length ? "warn" : "pass", jumpFrame: why.length ? b.startFrame : undefined,
      detail: `帯 ${b.id}（${b.startFrame}〜${b.endFrame}f）：${n}文字 ÷ ${sec.toFixed(2)}秒 ＝ ${rate.toFixed(1)}文字/秒（基準：14文字/秒以下、帯1件の表示 ${TELOP_SEC_MIN}〜${TELOP_SEC_MAX}秒。カットの尺では判定しません）${why.length ? "。" + why.join("、") : ""}` });
  }
  // Q20の回答：帯が重なるカットごとに照合する
  for (const b of bands) {
    const under = cutsUnder(p.cuts, b).filter(x => x.cut.tags.length);
    if (!under.length) { add({ id: "telop-tag-match", checkId: `telop-tag-match-${b.id}`, bandId: b.id, status: "pass", detail: `帯 ${b.id}：重なるカットにタグがないため判定の対象外です` }); continue; }
    const res = under.map(x => ({ id: x.cut.id, tags: x.cut.tags, hit: x.cut.tags.filter(t => t && b.text.includes(t)), start: Math.max(x.start, b.startFrame) }));
    const bad = res.filter(r => !r.hit.length);
    add({ id: "telop-tag-match", checkId: `telop-tag-match-${b.id}`, bandId: b.id, status: bad.length ? "warn" : "pass", jumpFrame: bad.length ? bad[0].start : undefined,
      detail: `帯 ${b.id}「${b.text}」：` + res.map(r => `${r.id}（タグ ${r.tags.join("・")}）${r.hit.length ? `一致：${r.hit.join("・")}` : "不一致"}`).join("／") +
        (bad.length ? `。帯の文が ${bad.map(r => r.id).join("、")} の映像と合っていない可能性があります（確認してください）` : "") });
  }
  for (const c of p.cuts) {
    if (!c.zoom.enabled) continue;
    const s = totalScale(c.zoom.ratePerSec, displayFrames(c));
    const sh = zoomCenterShift(c.zoom, s);
    const why = [];
    if (s > ZOOM_MAX + 1e-9) why.push(`総倍率が上限 ${ZOOM_MAX} を超えています`);
    if (c.zoom.ratePerSec < ZOOM_RATE_MIN - 1e-9 || c.zoom.ratePerSec > ZOOM_RATE_MAX + 1e-9) why.push(`ズーム量が目安（毎秒${ZOOM_RATE_MIN * 100}〜${ZOOM_RATE_MAX * 100}%）の外です`);
    if (sh.shifted) why.push(`中心が端に寄っているため、表示範囲が画面外に出ないよう実際の中心が (${sh.ex.toFixed(3)}, ${sh.ey.toFixed(3)}) にずれます（ずれ量 ${sh.shift.toFixed(3)}、基準：${ZOOM_SHIFT_WARN}以上で警告。フレームアウト）`);
    add({ id: "zoom-range", checkId: `zoom-range-${c.id}`, cutId: c.id, status: why.length ? "warn" : "pass",
      detail: `${c.id}：ズーム ${(c.zoom.ratePerSec * 100).toFixed(1)}%/秒、総倍率 ${s.toFixed(4)}（上限 ${ZOOM_MAX}）、指定の中心 (${c.zoom.centerX.toFixed(2)}, ${c.zoom.centerY.toFixed(2)})${why.length ? "。" + why.join("、") : ""}` });
  }
  if (!p.cuts.some(c => c.zoom.enabled)) add({ id: "zoom-range", checkId: "zoom-range", status: "pass", detail: "ズームが有効なカットはありません" });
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
