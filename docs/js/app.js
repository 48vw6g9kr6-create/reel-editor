// リール仕上げエディタ 本体（仕様書 v1.2：v1.1＋変更1〜13）
import { openZip } from "./zipread.js";
import { loadProjectJson, serializeProject } from "./schema.js";
import { analyze, checkAll, checkOne, rotationOk, sha256hex } from "./verify.js";
import { Engine, CancelledError, AUDIO_BITRATE } from "./engine.js";
import { mp4info } from "./mp4.js";
import * as QC from "./qc.js";
import * as Store from "./store.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const MIN_FRAMES = 9;           // 第4章 操作3
const HISTORY_MAX = 100;        // 第4.4章
const SAVE_INTERVAL = 5000;     // 第4.4章 間引きは最大5秒間隔
const RATE_MIN = 0, RATE_MAX = 0.05, RATE_STEP = 0.005;

// ---------------- 状態 ----------------
const S = {
  zip: null, zipName: null,
  project: null,           // 作業中のプロジェクト（schemaVersion 3）
  pending: null,           // ZIPへ適用待ちのプロジェクト（保存済みJSON・下書き由来）
  pendingSource: null,
  links: {},               // id -> { missing, missingWhat, paramReasons, fp:[], warnings:[], files:{final, base} }
  reference: null,         // 照合2・3の基準（ZIP内セグメントの多数派）
  overrides: new Set(),    // 指紋不一致を本人が明示確認してリンクしたパス
  selected: null,
  hist: [], hidx: -1,
  qc: null,                // { items, ex, at }
  qcStale: false,
  delivered: null,
  exporting: false,
  conversions: [],
  renders: {},             // id -> { status: running|ok|error, key, u8, seq, reasons[], error, ms }（再レンダリング結果。メモリ上だけに持ち、保存しない：第2.5章）
  renderKey: null,
};
window.__app = S; // 開発時の動作確認用

// ---------------- 画面 ----------------
function show(name) {
  for (const s of ["select", "edit", "qc"]) $(`screen-${s}`).hidden = s !== name;
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("on", t.dataset.screen === name));
  if (name !== "edit") pausePreview();
  if (name === "edit") renderEdit();
  if (name === "qc") renderQc();
}
document.querySelectorAll(".tab").forEach(t => t.onclick = () => {
  if (t.dataset.screen !== "select" && !S.project) return dialog("先に受け渡しZIPかプロジェクトJSONを読み込んでください。", [["OK"]]);
  show(t.dataset.screen);
});

function dialog(html, buttons) {
  return new Promise((res) => {
    $("dlgBody").innerHTML = html;
    $("dlgBtns").innerHTML = "";
    for (const [label, value, cls] of buttons) {
      const b = document.createElement("button"); b.textContent = label; b.value = value ?? label; if (cls) b.className = cls;
      $("dlgBtns").appendChild(b);
    }
    $("dlg").onclose = () => res($("dlg").returnValue);
    $("dlg").showModal();
  });
}

// ---------------- 読み込み（プロジェクト選択画面） ----------------
$("inZip").onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  $("zipStatus").textContent = `読み込み中：${f.name}（${(f.size / 1e6).toFixed(1)}MB）`;
  try {
    const t0 = performance.now();
    const zip = await openZip(f);
    const unlinked = S.project && !S.zip ? S.project : null; // 下書き・JSON単体で開いている作業中のプロジェクト
    S.zip = zip; S.zipName = f.name;
    $("zipStatus").textContent = `ZIPを開きました：${f.name}（${zip.names().length}ファイル、${Math.round(performance.now() - t0)}ms）`;
    let proj, conv = [], source;
    if (unlinked) { proj = unlinked; conv = S.conversions; source = S.pendingSource; }
    else {
      if (!zip.has("project.json")) throw new Error("ZIPのルートに project.json がありません");
      const text = new TextDecoder().decode(await zip.read("project.json"));
      const r = loadProjectJson(text);
      if (!r.ok) return showReport({ errors: r.errors, title: "受け渡しZIPの project.json" });
      proj = r.project; conv = r.conversions; source = "受け渡しZIPの project.json";
    }
    await linkProject(proj, conv, source);
  } catch (err) {
    $("zipStatus").textContent = `読み込めませんでした：${err.message}`;
  }
};

$("inJson").onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  const r = loadProjectJson(await f.text());
  if (!r.ok) { $("jsonStatus").textContent = ""; return showReport({ errors: r.errors, title: `プロジェクトJSON（${f.name}）` }); }
  $("jsonStatus").textContent = `適用します：${f.name}（元のファイルは変更しません。保存は別名で書き出します）`;
  if (S.zip) return linkProject(r.project, r.conversions, `プロジェクトJSON（${f.name}）`);
  // JSON単体：セグメント未リンク状態（第2.5章）
  S.pending = r.project; S.pendingSource = `プロジェクトJSON（${f.name}）`; S.conversions = r.conversions;
  startProject(structuredClone(r.project), { unlinked: true });
  showReport({ errors: [], conversions: r.conversions, title: S.pendingSource, unlinked: true });
};

function showReport({ errors = [], conversions = [], warnings = [], infos = [], blocks = [], title, unlinked, fp = [] }) {
  $("reportCard").hidden = false;
  const li = (cls, s) => `<li class="${cls}">${s}</li>`;
  let h = `<div class="muted">${esc(title)}</div>`;
  if (errors.length) {
    const rejected = errors.some(e => e.kind === "version");
    h += `<p class="note bad">${rejected ? "読み込みを拒否しました。" : "検証で問題が見つかったため、読み込みを止めました。一部の項目を落として開くことはしません。"}</p><ul class="rep">${errors.map(e => li("bad", esc(e.msg))).join("")}</ul>`;
    $("report").innerHTML = h; $("btnStart").hidden = true; return;
  }
  h += `<ul class="rep">${li("ok", "欠落・未知の項目はありません")}`;
  for (const c of conversions) h += li("warn", `変換：${esc(c)}`);
  if (conversions.length) h += li("warn", "変換前の元ファイルは変更していません。保存は schemaVersion 3 で、別名のファイルとして書き出します");
  if (unlinked) h += li("bad", "セグメント未リンクです。受け渡しZIPを読み込んでください");
  for (const b of blocks) h += li("bad", esc(b));
  for (const w of warnings) h += li("warn", esc(w));
  for (const i of infos) h += li("", esc(i));
  h += "</ul>";
  for (const x of fp) h += `<div class="banner bad">別ファイルの可能性：${esc(x.path)}（${esc(x.why)}）<br><button data-fp="${esc(x.path)}">内容を確認したうえでリンクする</button></div>`;
  $("report").innerHTML = h;
  $("report").querySelectorAll("button[data-fp]").forEach(b => b.onclick = async () => {
    const ok = await dialog(`<p><b>${esc(b.dataset.fp)}</b> はプロジェクトJSONに記録された指紋（sizeBytes・sha256）と一致しません。別のファイルの可能性があります。</p><p>このファイルをリンクしますか？</p>`, [["リンクしない", "no"], ["リンクする", "yes", "danger"]]);
    if (ok !== "yes") return;
    S.overrides.add(b.dataset.fp);
    await linkProject(S.project, S.conversions, S.pendingSource ?? "受け渡しZIP");
  });
  $("btnStart").hidden = false;
}
$("btnStart").onclick = () => show("edit");

function refsOf(p) {
  const r = [];
  for (const c of p.cuts) r.push({ id: c.id, kind: "final", ref: c.segmentFinal }, { id: c.id, kind: "base", ref: c.segmentBase });
  r.push({ id: "summary", kind: "final", ref: p.summaryScreen.segmentFinal }, { id: "summary", kind: "base", ref: p.summaryScreen.segmentBase });
  return r;
}

// セグメントのリンクと照合（第6.1章）。全件をメモリに載せず、1本ずつ読んで解放する
async function linkProject(proj, conversions, source) {
  S.conversions = conversions; S.pendingSource = source;
  const zip = S.zip;
  const refs = refsOf(proj);
  const links = {}, warnings = [], infos = [], blocks = [], fp = [], frameErrs = [];
  const analyzed = [];
  for (const id of [...proj.cuts.map(c => c.id), "summary"]) links[id] = { files: {}, paramReasons: [], missing: false, missingWhat: "" };
  let n = 0;
  for (const r of refs) {
    n++; $("zipStatus").textContent = `セグメントを照合中 ${n}/${refs.length}：${r.ref.path}`;
    const L = links[r.id];
    if (!zip.has(r.ref.path)) { L.missing = true; L.missingWhat += `${r.ref.path} がZIPにありません。`; blocks.push(`セグメント欠落：${r.ref.path}（${r.id}）`); continue; }
    const u8 = await zip.read(r.ref.path);
    const sizeOk = u8.length === r.ref.sizeBytes;
    const sha = await sha256hex(u8);
    const shaOk = sha === r.ref.sha256;
    if ((!sizeOk || !shaOk) && !S.overrides.has(r.ref.path)) {
      L.missing = true; L.missingWhat += `${r.ref.path} の指紋が一致しないためリンクしていません。`;
      fp.push({ path: r.ref.path, why: `${sizeOk ? "" : `サイズ ${u8.length}／記録 ${r.ref.sizeBytes}。`}${shaOk ? "" : "sha256 不一致"}` });
      continue;
    }
    if (!sizeOk || !shaOk) warnings.push(`${r.ref.path}：指紋不一致を本人が確認してリンクしました`);
    const an = analyze(u8);
    L.files[r.kind] = { path: r.ref.path, frames: an.v?.sampleCount ?? null, audioMs: an.a?.editDurationMs ?? an.a?.durationMs ?? null };
    analyzed.push({ ref: r.ref.path, id: r.id, kind: r.kind, an: { info: null, v: slimTrack(an.v), a: slimTrack(an.a) } });
    if (an.v && !an.v.cfr) warnings.push(`CFRではないセグメント：${r.ref.path}（このセグメントを含む書き出しはブロックします）`);
    if (an.v && !rotationOk(an.v)) warnings.push(`表示向きとピクセル向きが一致しません：${r.ref.path}（回転メタデータ ${an.v.matrix.join(",")}）`);
    const expect = r.id === "summary" ? proj.summaryScreen.durationFrames : proj.cuts.find(c => c.id === r.id).segmentDurationFrames;
    // Q15の回答：実ファイルのフレーム数がJSONの記録と違えば、受け渡しZIPの作成ミスとして読み込みを止める
    if (an.v && an.v.sampleCount !== expect) frameErrs.push({ kind: "frames", path: r.ref.path, msg: `${r.ref.path} のフレーム数は ${an.v.sampleCount} ですが、プロジェクトJSONの記録（${r.id === "summary" ? "summaryScreen.durationFrames" : "segmentDurationFrames"}）は ${expect} です` });
  }
  if (frameErrs.length) {
    S.zip = null; S.zipName = null;
    $("zipStatus").textContent = "セグメントのフレーム数がプロジェクトJSONの記録と一致しないため、読み込みを止めました";
    return showReport({ errors: frameErrs, title: source });
  }
  const { byRef, reference } = checkAll(analyzed);
  S.reference = reference;
  for (const x of analyzed) {
    const reasons = byRef.get(x.ref);
    if (reasons.length) {
      links[x.id].paramReasons.push(...reasons.map(s => `${x.kind === "final" ? "segmentFinal" : "segmentBase"}：${s}`));
      blocks.push(`パラメータ不一致：${x.ref}（${reasons.join("／")}）`);
    }
  }
  for (const c of proj.cuts) { const t = c.thumbnail; if (!zip.has(t)) warnings.push(`サムネイルがありません：${t}`); }
  S.links = links;
  $("zipStatus").textContent = `照合が終わりました（${refs.length}ファイル）`;
  const keepState = S.project && S.project.project.id === proj.project.id && S.project === proj;
  if (!keepState) startProject(structuredClone(proj), {});
  S.pending = null;
  const nr = [...proj.cuts.filter(c => c.needsRerender).map(c => c.id), ...(proj.summaryScreen.needsRerender ? ["まとめ画面"] : [])];
  if (nr.length) infos.push(`needsRerender のカットを segmentBase から再レンダリングして復元します：${nr.join("、")}`);
  showReport({ conversions, warnings, infos, blocks, title: source, fp });
  renderTimeline();
  syncRenders();
}
// 照合用に必要な値だけを残す（サンプル表などを保持しない）
function slimTrack(t) {
  if (!t) return null;
  const { sampleSizes, chunkOffsets, syncSamples, ...rest } = t;
  return { ...rest, syncSamples: syncSamples ? syncSamples.slice(0, 2) : syncSamples };
}

function startProject(p, { unlinked }) {
  S.project = p; S.selected = p.cuts[0]?.id ?? "summary";
  S.hist = [snap()]; S.hidx = 0; S.qc = null; S.qcStale = false; S.delivered = null; S.renders = {};
  if (unlinked) { S.links = {}; S.zip = null; }
  thumbCache.clear(); revokeAll();
  scheduleSave(true);
}

// ---------------- 履歴（第4.4章：スナップショット方式、最大100手） ----------------
const snap = () => JSON.stringify({ cuts: S.project.cuts, summaryScreen: S.project.summaryScreen });
function commit() {
  const s = snap();
  if (S.hist[S.hidx] === s) return;
  S.hist = S.hist.slice(0, S.hidx + 1); S.hist.push(s);
  if (S.hist.length > HISTORY_MAX + 1) S.hist.shift();
  S.hidx = S.hist.length - 1;
  afterChange();
}
function restoreSnap(s) { const o = JSON.parse(s); S.project.cuts = o.cuts; S.project.summaryScreen = o.summaryScreen; }
$("btnUndo").onclick = () => { if (S.hidx > 0) { S.hidx--; restoreSnap(S.hist[S.hidx]); afterChange(); } };
$("btnRedo").onclick = () => { if (S.hidx < S.hist.length - 1) { S.hidx++; restoreSnap(S.hist[S.hidx]); afterChange(); } };
function afterChange() {
  if (S.qc) S.qcStale = true;
  if (!S.project.cuts.find(c => c.id === S.selected) && S.selected !== "summary") S.selected = S.project.cuts[0]?.id ?? "summary";
  scheduleSave();
  renderEdit();
  syncRenders();
}

// ---------------- 自動保存（第4.4章・第6.3章） ----------------
let saveTimer = null, lastSave = 0, saving = false;
function scheduleSave(now) {
  if (!S.project) return;
  if (saveTimer) return;
  const wait = now ? 0 : Math.max(0, SAVE_INTERVAL - (Date.now() - lastSave));
  saveTimer = setTimeout(doSave, wait);
}
async function doSave() {
  saveTimer = null;
  if (!S.project || saving) return;
  saving = true; lastSave = Date.now();
  try {
    const p = S.project;
    const totalFrames = p.cuts.reduce((s, c) => s + QC.displayFrames(c), 0) + p.summaryScreen.durationFrames;
    const r = await Store.saveGeneration({ project: structuredClone(p), totalFrames, zipName: S.zipName });
    if (r.anomaly) {
      const a = await dialog(`<p>カット数が ${r.prev} → ${r.next} に減りました（半減以下）。</p><p>この状態を下書きの世代として確定しますか？「確定しない」を選ぶと、直前の世代が残ります。</p>`, [["確定しない", "no"], ["確定する", "yes", "primary"]]);
      if (a === "yes") await Store.confirmPending(); else await Store.discardPending();
    }
  } catch (e) { console.error("自動保存に失敗", e); }
  saving = false;
}
// Q13の回答：メモリ逼迫は検出できないため、落ちやすい場面（書き出しの開始前、画面を隠すとき）で即時に保存する
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushSave(); });
addEventListener("pagehide", () => flushSave());
export const flushSave = async () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } await doSave(); };
window.__flushSave = flushSave;

// ---------------- 編集画面 ----------------
const PX_PER_FRAME = 1.6;
const itemOf = (id) => id === "summary" ? null : S.project.cuts.find(c => c.id === id);
const linkMissing = (id) => !S.links[id] || S.links[id].missing;
const linkBad = (id) => linkMissing(id) || S.links[id].paramReasons.length > 0;

function renderEdit() {
  if (!S.project) return;
  $("unlinkedBanner").hidden = !!S.zip;
  $("btnUndo").disabled = S.hidx <= 0; $("btnRedo").disabled = S.hidx >= S.hist.length - 1;
  renderTimeline(); renderDetail(); preparePreview();
}

const thumbCache = new Map();
async function thumbUrl(path) {
  if (!S.zip || !S.zip.has(path)) return null;
  if (!thumbCache.has(path)) thumbCache.set(path, S.zip.read(path).then(u8 => URL.createObjectURL(new Blob([u8], { type: "image/jpeg" }))));
  return thumbCache.get(path);
}

function renderTimeline() {
  const tl = $("timeline"); if (!S.project) return;
  tl.innerHTML = "";
  const p = S.project;
  for (const c of p.cuts) {
    const d = document.createElement("div");
    const fr = QC.displayFrames(c);
    d.className = "clip" + (S.selected === c.id ? " sel" : "") + (linkBad(c.id) ? " missing" : "") + (QC.telopRate(c) > 14 ? " telopwarn" : "");
    d.style.width = `${Math.max(60, fr * PX_PER_FRAME)}px`;
    d.dataset.id = c.id;
    const flags = [];
    if (linkMissing(c.id)) flags.push(`<span class="flag bad">欠落</span>`);
    else if (linkBad(c.id)) flags.push(`<span class="flag bad">不一致</span>`);
    if (QC.telopRate(c) > 14) flags.push(`<span class="flag">${QC.telopRate(c).toFixed(1)}字/秒</span>`);
    if (c.needsRerender) flags.push(renderFlag(c.id));
    d.innerHTML = `<span class="lbl">${esc(c.id)}</span>${flags.join("")}<span class="frm">${fr}f / ${QC.fmtMs(fr)}ms</span><div class="h l"></div><div class="h r"></div>`;
    thumbUrl(c.thumbnail).then(u => { if (u) d.style.backgroundImage = `url(${u})`; });
    tl.appendChild(d);
    bindClip(d, c);
  }
  const s = document.createElement("div");
  s.className = "clip summary" + (S.selected === "summary" ? " sel" : "") + (linkBad("summary") ? " missing" : "");
  s.style.width = `${Math.max(60, p.summaryScreen.durationFrames * PX_PER_FRAME)}px`;
  s.innerHTML = `<span class="lbl">まとめ</span>${linkBad("summary") ? `<span class="flag bad">${linkMissing("summary") ? "欠落" : "不一致"}</span>` : ""}${p.summaryScreen.needsRerender ? renderFlag("summary") : ""}<span class="frm">${p.summaryScreen.durationFrames}f（固定）</span>`;
  s.onclick = () => select("summary");
  tl.appendChild(s);
  const total = p.cuts.reduce((a, c) => a + QC.displayFrames(c), 0) + p.summaryScreen.durationFrames;
  $("tlTotal").textContent = `カット ${p.cuts.length}件＋まとめ画面／総尺 ${total}f（${(total / 30).toFixed(2)}秒）`;
}

function select(id) { if (S.selected !== id) { S.selected = id; renderEdit(); } }

let tipTimer = null;
function tip(msg) {
  const t = $("tooltip"); t.textContent = msg; t.hidden = false;
  clearTimeout(tipTimer); tipTimer = setTimeout(() => t.hidden = true, 2500);
}

// 操作1（長押しドラッグで並べ替え）と操作3（端のドラッグでトリム）
function bindClip(el, cut) {
  const hl = el.querySelector(".h.l"), hr = el.querySelector(".h.r");
  for (const [h, side] of [[hl, "in"], [hr, "out"]]) {
    h.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      h.setPointerCapture(e.pointerId);
      pausePreview(); select(cut.id);
      const c = itemOf(cut.id); const x0 = e.clientX; const v0 = side === "in" ? c.trimInFrame : c.trimOutFrame;
      showDragThumb(c);
      const move = (ev) => {
        const df = Math.round((ev.clientX - x0) / PX_PER_FRAME);
        const r = setTrim(c, side, v0 + df, false);
        if (r.stopped) tip(r.stopped);
        renderTimelineLight(c);
      };
      const up = () => {
        h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); h.removeEventListener("pointercancel", up);
        hideDragThumb(); finishTrim(c);
      };
      h.addEventListener("pointermove", move); h.addEventListener("pointerup", up); h.addEventListener("pointercancel", up);
    });
  }
  let pressTimer = null, dragging = false, startX = 0, startY = 0;
  el.addEventListener("pointerdown", (e) => {
    if (e.target.classList.contains("h")) return;
    startX = e.clientX; startY = e.clientY; dragging = false;
    pressTimer = setTimeout(() => { dragging = true; pausePreview(); el.classList.add("dragging"); el.setPointerCapture(e.pointerId); $("timeline").style.touchAction = "none"; tip("並べ替え：移動先で指を離します"); }, 450);
  });
  el.addEventListener("pointermove", (e) => {
    if (!dragging) { if (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8) clearTimeout(pressTimer); return; }
    e.preventDefault(); markDrop(dropIndex(e.clientX, cut.id));
  });
  const end = (e) => {
    clearTimeout(pressTimer);
    $("timeline").style.touchAction = "";
    if (!dragging) { if (e.type === "pointerup" && Math.abs(e.clientX - startX) < 8) select(cut.id); return; }
    dragging = false; el.classList.remove("dragging");
    const to = dropIndex(e.clientX, cut.id);
    clearDrop();
    reorder(cut.id, to);
  };
  el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  // iOS：長押し後のドラッグでタイムラインがスクロールしないようにする
  el.addEventListener("touchmove", (e) => { if (dragging) e.preventDefault(); }, { passive: false });
  el.addEventListener("contextmenu", (e) => e.preventDefault());
}
function dropIndex(x, movingId) {
  const clips = [...$("timeline").querySelectorAll(".clip:not(.summary)")].filter(c => c.dataset.id !== movingId);
  let i = 0; for (const c of clips) { const r = c.getBoundingClientRect(); if (x > r.left + r.width / 2) i++; }
  return i;
}
function markDrop(i) {
  clearDrop();
  const clips = [...$("timeline").querySelectorAll(".clip:not(.summary):not(.dragging)")];
  const m = document.createElement("div"); m.className = "dropmark";
  $("timeline").insertBefore(m, clips[i] ?? $("timeline").querySelector(".clip.summary"));
}
const clearDrop = () => $("timeline").querySelectorAll(".dropmark").forEach(m => m.remove());

export function reorder(id, to) {
  const cuts = S.project.cuts; const from = cuts.findIndex(c => c.id === id);
  if (from < 0) return;
  const [c] = cuts.splice(from, 1); cuts.splice(Math.max(0, Math.min(to, cuts.length)), 0, c);
  commit();
}

// トリム（第4章 操作3）。戻り値 { stopped: 理由 }
export function setTrim(c, side, value, doCommit = true) {
  let stopped = null;
  if (side === "in") {
    const max = c.trimOutFrame - MIN_FRAMES;
    if (value < 0) { value = 0; stopped = "先頭（0フレーム）より前には伸ばせません"; }
    if (value > max) { value = max; stopped = `カットの最小長は${MIN_FRAMES}フレーム（300ms）です。これより短くはできません`; }
    c.trimInFrame = value;
  } else {
    const min = c.trimInFrame + MIN_FRAMES;
    if (value > c.segmentDurationFrames) { value = c.segmentDurationFrames; stopped = `セグメントの長さ（${c.segmentDurationFrames}フレーム）より後には伸ばせません`; }
    if (value < min) { value = min; stopped = `カットの最小長は${MIN_FRAMES}フレーム（300ms）です。これより短くはできません`; }
    c.trimOutFrame = value;
  }
  if (doCommit) finishTrim(c);
  return { stopped };
}
function finishTrim(c) {
  const before = JSON.parse(S.hist[S.hidx]).cuts.find(x => x.id === c.id);
  if (before && (before.trimInFrame !== c.trimInFrame || before.trimOutFrame !== c.trimOutFrame)) {
    QC.invalidateCut(S.project.qcAcknowledgements, c.id, "trim");
    clampZoom(c, true);
  }
  commit();
}
function renderTimelineLight(c) {
  const el = $("timeline").querySelector(`.clip[data-id="${c.id}"]`);
  if (!el) return;
  const fr = QC.displayFrames(c);
  el.style.width = `${Math.max(60, fr * PX_PER_FRAME)}px`;
  el.querySelector(".frm").textContent = `${fr}f / ${QC.fmtMs(fr)}ms`;
  $("dragThumb").title = `in ${c.trimInFrame} / out ${c.trimOutFrame}`;
  $("previewMsg").textContent = `トリム中：in ${c.trimInFrame}f（${QC.fmtMs(c.trimInFrame)}ms）／out ${c.trimOutFrame}f（${QC.fmtMs(c.trimOutFrame)}ms）／表示 ${fr}f`;
}
async function showDragThumb(c) {
  const u = await thumbUrl(c.thumbnail); const img = $("dragThumb");
  if (u) { img.src = u; img.hidden = false; }
}
function hideDragThumb() { $("dragThumb").hidden = true; }

// 操作5のクランプ（第4章）：総倍率 1 + ratePerSec × 表示秒数 が 1.06 を超えないように ratePerSec を丸める
function clampZoom(c, announce) {
  if (!c.zoom.enabled) return false;
  const sec = QC.displayFrames(c) / 30;
  const maxRate = (QC.ZOOM_MAX - 1) / sec;
  if (c.zoom.ratePerSec > maxRate + 1e-12) {
    const before = c.zoom.ratePerSec;
    c.zoom.ratePerSec = +maxRate.toFixed(6);
    c.needsRerender = true;
    QC.invalidateCut(S.project.qcAcknowledgements, c.id, "zoom");
    if (announce) dialog(`<p>総倍率が上限（${QC.ZOOM_MAX}）を超えるため、ズーム量を丸めました。</p><p>${c.id}：${(before * 100).toFixed(2)}%/秒 → ${(c.zoom.ratePerSec * 100).toFixed(2)}%/秒（表示 ${sec.toFixed(2)}秒、総倍率 ${QC.totalScale(c.zoom.ratePerSec, QC.displayFrames(c)).toFixed(4)}）</p>`, [["OK"]]);
    return true;
  }
  return false;
}

function renderDetail() {
  const d = $("detail"); const p = S.project;
  if (S.selected === "summary") {
    const s = p.summaryScreen;
    d.innerHTML = `<h3>まとめ画面（静止画カット・末尾固定）</h3>
      <div class="muted">尺 ${s.durationFrames}フレーム（${QC.fmtMs(s.durationFrames)}ms）／背景固定</div>
      ${linkBad("summary") ? `<div class="note bad">${esc(linkMissing("summary") ? S.links.summary?.missingWhat || "未リンク" : S.links.summary.paramReasons.join("／"))}</div>` : ""}
      <div class="muted" style="margin-top:6px">文面（行の追加・削除はできません）</div>
      ${s.lines.map((l, i) => `<input type="text" data-line="${i}" value="${esc(l)}">`).join("")}
      ${s.needsRerender ? `<div class="note">${renderNote("summary")}</div>` : ""}`;
    d.querySelectorAll("input[data-line]").forEach(inp => {
      inp.oninput = async () => { if (editingId !== "summary") { editingId = "summary"; await preparePreview(); } updateSummaryOverlay(inp); };
      inp.onblur = () => { if (editingId) { editingId = null; preparePreview(); } };
      inp.onchange = () => {
        const i = +inp.dataset.line; if (s.lines[i] === inp.value) return;
        editingId = null; s.lines[i] = inp.value; s.needsRerender = true; commit();
      };
    });
    return;
  }
  const c = itemOf(S.selected); if (!c) { d.innerHTML = `<p class="muted">カットがありません。</p>`; return; }
  const fr = QC.displayFrames(c), rate = QC.telopRate(c);
  const scale = QC.totalScale(c.zoom.ratePerSec, fr);
  d.innerHTML = `<h3>${esc(c.id)} <span class="muted">${c.tags.map(esc).join("・")}</span></h3>
    ${linkBad(c.id) ? `<div class="note bad">${esc(linkMissing(c.id) ? S.links[c.id]?.missingWhat || "未リンク（受け渡しZIPを読み込んでください）" : S.links[c.id].paramReasons.join("／"))}</div>` : ""}
    <div class="row"><span>速度 ${c.speed}倍</span><span class="muted">（Claudeの指定値。変更できません）</span></div>
    <div class="row"><b>トリム</b> 表示 ${fr}f（${QC.fmtMs(fr)}ms）／セグメント ${c.segmentDurationFrames}f</div>
    <div class="row">in ${c.trimInFrame}f（${QC.fmtMs(c.trimInFrame)}ms）<button data-t="in,-1">−1f</button><button data-t="in,1">＋1f</button></div>
    <div class="row">out ${c.trimOutFrame}f（${QC.fmtMs(c.trimOutFrame)}ms）<button data-t="out,-1">−1f</button><button data-t="out,1">＋1f</button></div>
    <div class="row"><b>テロップ</b>${c.telop ? `<span class="muted">${QC.charCount(c.telop.text)}文字／${(fr / 30).toFixed(2)}秒＝${rate.toFixed(1)}文字/秒</span>${rate > 14 ? `<span class="note">14文字/秒を超えています</span>` : ""}` : ""}</div>
    ${c.telop ? `<textarea id="telopText" rows="2">${esc(c.telop.text)}</textarea><div id="telopFit"></div>` : `<div class="muted">テロップなし（追加はClaude側の再出力で行います）</div>`}
    ${c.needsRerender ? `<div class="note">${renderNote(c.id)}</div>` : ""}
    <div class="row"><b>ズーム</b><label class="chk"><input type="checkbox" id="zEn" ${c.zoom.enabled ? "checked" : ""}> 有効</label></div>
    <div class="row">ズーム量 <b id="zRateV">${(c.zoom.ratePerSec * 100).toFixed(2)}%/秒</b> <span class="muted">総倍率 ${scale.toFixed(4)}（上限 ${QC.ZOOM_MAX}）</span></div>
    <input type="range" id="zRate" min="${RATE_MIN}" max="${RATE_MAX}" step="${RATE_STEP}" value="${c.zoom.ratePerSec}" ${c.zoom.enabled ? "" : "disabled"}>
    <div class="row">中心 X ${c.zoom.centerX.toFixed(2)}／Y ${c.zoom.centerY.toFixed(2)} <button id="zCenter" ${c.zoom.enabled ? "" : "disabled"}>${centerMode ? "中心指定を終える" : "プレビューをタップして中心を指定"}</button></div>
    ${scale > QC.ZOOM_MAX + 1e-9 ? `<div class="note">読み込んだ総倍率が上限を超えています（検品で警告します）</div>` : ""}
    <div class="row" style="margin-top:12px"><button id="btnDelete" class="danger">このカットを削除</button></div>`;
  d.querySelectorAll("button[data-t]").forEach(b => b.onclick = () => {
    const [side, df] = b.dataset.t.split(","); pausePreview();
    const r = setTrim(c, side, (side === "in" ? c.trimInFrame : c.trimOutFrame) + +df);
    if (r.stopped) tip(r.stopped);
  });
  const ta = $("telopText");
  if (ta) {
    showTelopFit(ta.value);
    ta.oninput = async () => {
      showTelopFit(ta.value);
      pausePreview();
      showTelopOverlay(ta.value);
      if (editingId !== c.id) { editingId = c.id; await preparePreview(); showTelopOverlay(ta.value); }
    };
    ta.onchange = () => { editingId = null; setTelop(c, ta.value); }; // フォーカスアウトで1手（第4.4章）
    ta.onblur = () => { if (editingId) { editingId = null; preparePreview(); } };
  }
  $("zEn").onchange = (e) => setZoom(c, { enabled: e.target.checked });
  $("zRate").oninput = (e) => { $("zRateV").textContent = `${(+e.target.value * 100).toFixed(2)}%/秒`; };
  $("zRate").onchange = (e) => setZoom(c, { ratePerSec: +e.target.value });
  $("zCenter").onclick = () => {
    centerMode = !centerMode; renderDetail(); preparePreview();
    if (centerMode) $("preview").scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  $("btnDelete").onclick = () => deleteCut(c.id);
}

// Q16の回答：テロップは本人が入れた改行だけで改行する。画面の右端からはみ出る行があれば、編集画面で注意を出す
let measureCtx = null;
export function telopOverflow(text) {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  measureCtx.font = `${QC.TELOP_FONT_PX}px "IPAMincho"`;
  return text.split(/\r?\n/).map((l, i) => ({ line: i + 1, width: measureCtx.measureText(l).width, chars: Array.from(l).length }))
    .filter(x => x.width > QC.TELOP_MAX_W);
}
function showTelopFit(text) {
  const el = $("telopFit"); if (!el) return;
  const over = telopOverflow(text);
  el.className = over.length ? "note" : "muted";
  el.textContent = over.length
    ? `画面の右端からはみ出します：${over.map(x => `${x.line}行目（${x.chars}文字、幅 ${Math.round(x.width)}／${QC.TELOP_MAX_W}px）`).join("、")}。自動では改行しないため、改行を入れてください`
    : "改行は入力したとおりに焼き込みます（自動では改行しません）";
}
document.fonts?.load(`${QC.TELOP_FONT_PX}px "IPAMincho"`).then(() => { if ($("telopText")) showTelopFit($("telopText").value); }).catch(() => {});

export function setTelop(c, text) {
  if (!c.telop || c.telop.text === text) return;
  c.telop.text = text; c.needsRerender = true;
  QC.invalidateCut(S.project.qcAcknowledgements, c.id, "telop");
  commit();
}
export function setZoom(c, patch) {
  const before = JSON.stringify(c.zoom);
  Object.assign(c.zoom, patch);
  if (patch.ratePerSec != null) c.zoom.ratePerSec = Math.min(RATE_MAX, Math.max(RATE_MIN, patch.ratePerSec));
  clampZoom(c, true);
  if (JSON.stringify(c.zoom) === before) { renderDetail(); return; }
  c.needsRerender = true;
  QC.invalidateCut(S.project.qcAcknowledgements, c.id, "zoom");
  commit();
}
export async function deleteCut(id) {
  if (S.project.cuts.length === 1) {
    const a = await dialog("<p>このカットを削除すると、カットが0件になります。0件の間は書き出しできません。削除しますか？</p>", [["やめる", "no"], ["削除する", "yes", "danger"]]);
    if (a !== "yes") return;
  }
  S.project.cuts = S.project.cuts.filter(c => c.id !== id);
  commit();
}

// ---------------- プレビュー（第4.3章：ダブルバッファ） ----------------
let centerMode = false;
let editingId = null; // テロップ・まとめ画面の文面を入力中のカット（入力中は segmentBase＋重ね表示）
const urlCache = new Map(); // path -> url（現在と次のカットだけを保持）
async function segUrl(path) {
  if (!urlCache.has(path)) {
    const m = path.match(/^mem:([^:]+):/);
    const src = m ? Promise.resolve(S.renders[m[1]]?.u8) : S.zip.read(path);
    urlCache.set(path, src.then(u8 => { if (!u8) throw new Error("再レンダリング結果がありません"); return URL.createObjectURL(new Blob([u8], { type: "video/mp4" })); }));
  }
  return urlCache.get(path);
}
function keepUrls(paths) {
  // 再生中・先読み中の video 要素が参照しているURLは解放しない
  const inUse = [...paths, ...["vA", "vB"].map(id => $(id).dataset.path).filter(Boolean)];
  for (const [p, u] of urlCache) if (!inUse.includes(p)) { u.then(URL.revokeObjectURL); urlCache.delete(p); }
}
function revokeAll() {
  for (const id of ["vA", "vB"]) { const v = $(id); v.removeAttribute("src"); delete v.dataset.path; v.load(); }
  for (const [, u] of urlCache) u.then(URL.revokeObjectURL);
  urlCache.clear();
}

function playlist() {
  const p = S.project, list = [];
  for (const c of p.cuts) list.push({ id: c.id, cut: c, inF: c.trimInFrame, outF: c.trimOutFrame, nr: c.needsRerender, editing: editingId === c.id || (centerMode && S.selected === c.id), path: null });
  list.push({ id: "summary", inF: 0, outF: p.summaryScreen.durationFrames, nr: p.summaryScreen.needsRerender, editing: editingId === "summary" });
  for (const it of list) {
    const r = S.renders[it.id];
    const rendered = it.nr && !it.editing && r?.status === "ok" && r.key === renderKey(it.id) && !r.reasons.length;
    it.useBase = it.editing || (it.nr && !rendered);
    const ref = it.id === "summary" ? (it.useBase ? p.summaryScreen.segmentBase : p.summaryScreen.segmentFinal) : (it.useBase ? it.cut.segmentBase : it.cut.segmentFinal);
    it.path = rendered ? `mem:${it.id}:${r.seq}` : ref.path;
  }
  return list;
}
let play = { idx: 0, playing: false, front: "vA" };
async function loadInto(vid, it) {
  const v = $(vid);
  if (!S.zip || linkMissing(it.id)) { v.removeAttribute("src"); v.load(); return false; }
  let u = await segUrl(it.path);
  if (!urlCache.has(it.path)) u = await segUrl(it.path); // 待っている間に解放された場合は作り直す
  if (v.dataset.path !== it.path || v.src !== u) { v.src = u; v.dataset.path = it.path; }
  await new Promise(r => { if (v.readyState >= 1) r(); else v.addEventListener("loadedmetadata", r, { once: true }); });
  v.currentTime = it.inF / 30 + 0.001;
  return true;
}
// プレビューの準備は直列に行う（並行すると、片方が解放したURLをもう片方が使うことがある）
let prepChain = Promise.resolve();
function preparePreview() {
  prepChain = prepChain.then(preparePreviewNow).catch((e) => console.warn("preview", e));
  return prepChain;
}
async function preparePreviewNow() {
  if (!S.project) return;
  const list = playlist();
  const idx = Math.max(0, list.findIndex(x => x.id === S.selected));
  play.idx = idx;
  const it = list[idx];
  keepUrls([it.path, list[idx + 1]?.path].filter(Boolean));
  $("previewMsg").textContent = !S.zip ? "セグメント未リンク" : linkMissing(it.id) ? `${it.id}：セグメントがありません` : (it.useBase ? "近似プレビュー（segmentBase＋重ね表示）" : it.path.startsWith("mem:") ? "再レンダリング済み" : "");
  const ok = await loadInto(play.front, it);
  $(play.front).classList.toggle("on", ok); $(other()).classList.remove("on");
  overlaysFor(it, 0);
  if (list[idx + 1]) await loadInto(other(), list[idx + 1]).catch(() => {});
}
const other = () => play.front === "vA" ? "vB" : "vA";
function overlaysFor(it, tSec) {
  const ov = $("telopOverlay"), so = $("summaryOverlay"), v = $(play.front);
  ov.hidden = true; so.hidden = true; v.style.transform = ""; $("centerMark").hidden = true;
  if (it.id === "summary") {
    if (it.useBase) { so.textContent = S.project.summaryScreen.lines.join("\n"); so.hidden = false; }
    return;
  }
  const c = it.cut;
  if (it.useBase) {
    if (c.telop) { ov.textContent = editingId === c.id && $("telopText") ? $("telopText").value : c.telop.text; ov.hidden = false; }
    if (c.zoom.enabled) {
      const s = 1 + c.zoom.ratePerSec * tSec;
      v.style.transformOrigin = `${c.zoom.centerX * 100}% ${c.zoom.centerY * 100}%`;
      v.style.transform = `scale(${s})`;
    }
  }
  if (centerMode && S.selected === c.id) {
    const m = $("centerMark"); m.hidden = false; m.style.left = `${c.zoom.centerX * 100}%`; m.style.top = `${c.zoom.centerY * 100}%`;
  }
}
function showTelopOverlay(text) {
  const ov = $("telopOverlay"); ov.textContent = text; ov.hidden = false;
  $("previewMsg").textContent = "入力中（近似表示）";
}
function updateSummaryOverlay() {
  const so = $("summaryOverlay");
  so.textContent = [...$("detail").querySelectorAll("input[data-line]")].map(i => i.value).join("\n"); so.hidden = false;
}
$("preview").addEventListener("click", (e) => {
  if (!centerMode) return;
  const c = itemOf(S.selected); if (!c) return;
  const r = $("preview").getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  setZoom(c, { centerX: +x.toFixed(2), centerY: +y.toFixed(2) });
});
function pausePreview() {
  play.playing = false; $("btnPlay").textContent = "▶ 再生";
  for (const id of ["vA", "vB"]) $(id).pause();
}
$("chkSound").onchange = (e) => { for (const id of ["vA", "vB"]) $(id).muted = !e.target.checked; };
$("btnPlay").onclick = async () => {
  if (play.playing) return pausePreview();
  play.playing = true; $("btnPlay").textContent = "❚❚ 停止";
  await preparePreview();
  runFrom(play.idx);
};
async function runFrom(idx) {
  const list = playlist();
  while (play.playing && idx < list.length) {
    const it = list[idx]; S.selected = it.id; renderTimeline();
    const v = $(play.front);
    if (!(await loadInto(play.front, it))) { $("previewMsg").textContent = `${it.id}：セグメントがありません`; await new Promise(r => setTimeout(r, 600)); idx++; continue; }
    v.classList.add("on"); $(other()).classList.remove("on");
    $("previewMsg").textContent = it.useBase ? "近似プレビュー（segmentBase＋重ね表示）" : "";
    overlaysFor(it, 0);
    if (list[idx + 1]) { keepUrls([it.path, list[idx + 1].path]); loadInto(other(), list[idx + 1]).catch(() => {}); }
    await v.play().catch(() => {});
    await new Promise((res) => {
      const end = it.outF / 30;
      const tick = () => {
        if (!play.playing) return res();
        const t = v.currentTime;
        $("playPos").textContent = `${it.id} ${Math.floor(t * 30)}f`;
        if (it.useBase) overlaysFor(it, t - it.inF / 30);
        if (t >= end - 0.5 / 30 || v.ended) return res();
        if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(tick); else requestAnimationFrame(tick);
      };
      tick();
    });
    v.pause();
    if (!play.playing) break;
    play.front = other(); idx++;
  }
  if (play.playing) { pausePreview(); S.selected = list[0]?.id; renderEdit(); }
}

// ---------------- プロジェクトJSONの書き出し（正本） ----------------
$("btnSaveJson").onclick = () => {
  const p = S.project; if (!p) return;
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  download(new Blob([serializeProject(p)], { type: "application/json" }), `${p.project.id}_v3_${ts}.json`);
};
function download(blob, name) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ---------------- 再レンダリング（第2.3章、第2.5章、第4章 操作4・5、第5章） ----------------
// 編集の確定時と再開時に、needsRerender のカット（まとめ画面を含む）を segmentBase から再レンダリングする。
// 結果はメモリ上だけに持つ（保存しない）。生成直後に照合1〜3を行う（第6.1章 変更13）
let engine = null, output = null, exportLog = [];
const coreBase = new URL("./vendor/core/", location.href).href;
const fontUrl = new URL("./fonts/ipam.ttf", location.href).href;
let engineChain = Promise.resolve();
let renderSeq = 0;
const renderLog = [];
// ffmpeg.wasm は1つだけ使い、処理は直列に行う（再レンダリングと書き出しが同時に走らないようにする）
function withEngine(fn) {
  const run = engineChain.then(async () => {
    if (!engine) engine = new Engine(coreBase);
    await engine.load();
    return fn(engine);
  });
  engineChain = run.catch(() => {});
  return run;
}
export function renderKey(id) {
  if (id === "summary") return JSON.stringify(S.project.summaryScreen.lines);
  const c = itemOf(id); if (!c) return null;
  const zoomOn = c.zoom.enabled && c.zoom.ratePerSec > 0;
  // ズームの起点は trimInFrame（Q3の回答）なので、ズームが有効なカットはトリムの開始位置も焼き込み結果に影響する
  return JSON.stringify({ telop: c.telop?.text ?? null, zoom: zoomOn ? c.zoom : null, trimIn: zoomOn ? c.trimInFrame : null });
}
S.renderKey = renderKey;
const needsRender = (id) => id === "summary" ? S.project.summaryScreen.needsRerender : !!itemOf(id)?.needsRerender;
const renderFresh = (id) => { const r = S.renders[id]; return r?.status === "ok" && r.key === renderKey(id); };
function renderFlag(id) {
  const r = S.renders[id], fresh = r && r.key === renderKey(id);
  if (fresh && r.status === "ok") return r.reasons.length ? `<span class="flag bad">再描画不一致</span>` : `<span class="flag ok">再描画済</span>`;
  if (fresh && r.status === "error") return `<span class="flag bad">再描画失敗</span>`;
  return `<span class="flag">再描画待ち</span>`;
}
function renderNote(id) {
  const r = S.renders[id], fresh = r && r.key === renderKey(id);
  const what = id === "summary" ? "文面を修正済みです。" : "テロップまたはズームを変更済みです。";
  if (fresh && r.status === "ok" && !r.reasons.length) return `${what}segmentBase から再レンダリングしました（${(r.ms / 1000).toFixed(1)}秒、照合1〜3一致）。この結果は保存されないため、次回の再開時にも再レンダリングします。`;
  if (fresh && r.status === "ok") return `${what}再レンダリング結果が固定表と一致しません（${esc(r.reasons.join("／"))}）。アプリの不具合として扱い、書き出しをブロックします。`;
  if (fresh && r.status === "error") return `${what}再レンダリングに失敗しました：${esc(r.error)}`;
  if (!S.zip) return `${what}受け渡しZIPを読み込むと、segmentBase から再レンダリングします。プレビューは近似表示です。`;
  return `${what}segmentBase から再レンダリングしています。完了までプレビューは近似表示です。`;
}
const queued = new Set();
export function syncRenders() {
  if (!S.project || !S.zip) return;
  const ids = [...S.project.cuts.map(c => c.id), "summary"];
  for (const id of ids) {
    if (!needsRender(id) || linkMissing(id) || editingId === id || queued.has(id)) continue;
    const r = S.renders[id];
    if (r && r.key === renderKey(id) && r.status !== "running") continue;
    queued.add(id);
    withEngine((eng) => doRender(eng, id)).catch((e) => console.warn("render", e)).finally(() => {
      queued.delete(id);
      if (S.project) { renderTimeline(); if (S.selected === id) { renderDetail(); if (!play.playing) preparePreview(); } if (!$("screen-qc").hidden) renderQc(); }
      syncRenders(); // 処理中に再度変更された場合
    });
  }
}
// 1件の再レンダリング（engine の直列処理の中で呼ぶ）
async function doRender(eng, id) {
  if (!S.project || !needsRender(id) || editingId === id) return;
  const key = renderKey(id);
  if (S.renders[id]?.key === key && S.renders[id].status === "ok") return S.renders[id];
  const t0 = performance.now();
  S.renders[id] = { status: "running", key };
  try {
    await eng.ensureFont(fontUrl);
    let bytes, expect;
    if (id === "summary") {
      const ss = S.project.summaryScreen; expect = ss.durationFrames;
      await eng.write("rb_in.mp4", await S.zip.read(ss.segmentBase.path));
      bytes = await eng.rerenderSummary("rb_in.mp4", "rb_out.mp4", JSON.parse(key));
    } else {
      const c = itemOf(id); expect = c.segmentDurationFrames;
      await eng.write("rb_in.mp4", await S.zip.read(c.segmentBase.path));
      bytes = await eng.rerenderCut("rb_in.mp4", "rb_out.mp4", { telop: c.telop?.text ?? null, zoom: c.zoom, trimInFrame: c.trimInFrame });
    }
    await eng.del("rb_in.mp4"); await eng.del("rb_out.mp4");
    const an = analyze(bytes);
    const reasons = checkOne(an, S.reference);
    if (an.v?.sampleCount !== expect) reasons.push(`フレーム数 ${an.v?.sampleCount}（segmentBase ${expect}）`);
    const ms = performance.now() - t0;
    renderLog.push(`[${new Date().toISOString()}] 再レンダリング ${id}：${Math.round(ms)}ms、照合1〜3 ${reasons.length ? "不一致 " + reasons.join("／") : "一致"}`);
    if (renderKey(id) !== key) { delete S.renders[id]; return null; } // 処理中に変更された：結果は使わない
    return S.renders[id] = { status: "ok", key, u8: bytes, seq: ++renderSeq, reasons, ms };
  } catch (e) {
    await eng.del("rb_in.mp4").catch(() => {});
    if (e instanceof CancelledError) { delete S.renders[id]; engine = null; throw e; }
    renderLog.push(`[${new Date().toISOString()}] 再レンダリング ${id}：失敗 ${e.message}`);
    S.renders[id] = { status: "error", key, error: e.message, reasons: [] };
    throw e;
  }
}

// ---------------- 検品・書き出し画面 ----------------

function renderQc() {
  if (!S.project) return;
  $("chkFade").checked = S.project.project.audioJoin.boundaryCrossfade.enabled;
  const bl = QC.exportBlockers(S);
  $("blockers").textContent = bl.length ? "書き出しできません：\n・" + bl.join("\n・") : "";
  $("btnExport").disabled = bl.length > 0 || S.exporting;
  $("qcStale").hidden = !S.qcStale;
  renderQcList(); renderAcks(); renderDeliver();
}

function renderQcList() {
  if (!S.qc) return;
  const acks = S.project.qcAcknowledgements;
  const order = { fail: 0, pending: 1, warn: 2, pass: 3 };
  const items = [...S.qc.items].sort((a, b) => (a.hard === b.hard ? 0 : a.hard ? -1 : 1) || order[a.status] - order[b.status]);
  let h = "";
  for (const it of items) {
    const acked = !it.hard && it.status === "warn" && QC.isAcked(acks, it.checkId);
    const st = acked ? "acked" : it.status;
    const stLabel = { fail: "ハード失敗", warn: "警告", pass: "合格", pending: "未実施", acked: "確認済み" }[st];
    h += `<div class="qi"><span class="st ${st}">${stLabel}</span><b>${esc(QC.LABEL[it.id])}</b> <span class="id">${esc(it.checkId)}</span><div>${esc(it.detail)}</div>`;
    if (it.jumpFrame != null) h += `<button data-jump="${it.jumpFrame}">タイムラインの該当位置へ</button> `;
    if (!it.hard && it.status === "warn" && !acked) h += `<div class="row"><input type="text" placeholder="メモ（任意）" data-note="${esc(it.checkId)}"><button data-ack="${esc(it.checkId)}">確認済みにする</button></div>`;
    h += `</div>`;
  }
  $("qcList").innerHTML = h;
  $("qcList").querySelectorAll("button[data-ack]").forEach(b => b.onclick = () => {
    const id = b.dataset.ack; const note = $("qcList").querySelector(`input[data-note="${CSS.escape(id)}"]`)?.value ?? "";
    acknowledge(id, note);
  });
  $("qcList").querySelectorAll("button[data-jump]").forEach(b => b.onclick = () => jumpToFrame(+b.dataset.jump));
}
export function acknowledge(checkId, note) {
  S.project.qcAcknowledgements.push({ checkId, acknowledgedAt: new Date().toISOString(), note });
  scheduleSave(); renderQc();
}
function renderAcks() {
  const a = S.project.qcAcknowledgements;
  $("ackList").innerHTML = a.length ? a.map(x => `<div class="qi"><span class="st ${x.invalidatedAt ? "pending" : "acked"}">${x.invalidatedAt ? "失効" : "有効"}</span>${esc(x.checkId)} <span class="muted">${esc(x.acknowledgedAt)}${x.note ? `／${esc(x.note)}` : ""}${x.invalidatedAt ? `／失効 ${esc(x.invalidatedAt)}（${esc(x.invalidatedReason)}）` : ""}</span></div>`).join("") : "記録はありません";
}
function renderDeliver() {
  const btn = $("btnDeliver");
  if (S.delivered) { $("deliverState").textContent = `納品完了：${S.delivered}`; btn.disabled = true; return; }
  if (!S.qc) { $("deliverState").textContent = "書き出しと自動検品が済んでいません"; btn.disabled = true; return; }
  const d = QC.deliverable(S.qc.items, S.project.qcAcknowledgements);
  const why = [];
  if (S.qcStale) why.push("書き出し後に編集されています（書き出しをやり直してください）");
  if (d.hardFail.length) why.push(`ハード失敗 ${d.hardFail.length}件`);
  if (d.pending.length) why.push(`未実施の検品 ${d.pending.length}件`);
  if (d.unacked.length) why.push(`未確認の警告 ${d.unacked.length}件`);
  $("deliverState").textContent = why.length ? "納品完了にできません：" + why.join("、") : "納品完了にできます";
  btn.disabled = why.length > 0;
}
$("btnDeliver").onclick = async () => {
  const a = await dialog("<p>納品完了として確定しますか？</p>", [["やめる", "no"], ["確定する", "yes", "primary"]]);
  if (a === "yes") { S.delivered = new Date().toLocaleString("ja-JP"); renderDeliver(); }
};
function jumpToFrame(f) {
  let acc = 0;
  for (const c of S.project.cuts) { const d = QC.displayFrames(c); if (f < acc + d) { S.selected = c.id; break; } acc += d; S.selected = "summary"; }
  show("edit");
  const el = $("timeline").querySelector(".clip.sel"); el?.scrollIntoView({ inline: "center", behavior: "smooth" });
  tip(`書き出しファイルの ${f}フレーム目（${(f / 30).toFixed(2)}秒）付近です`);
}

function progress(text, frac) {
  $("progress").hidden = false; $("progText").textContent = text;
  if (frac != null) $("progBar").style.width = `${Math.round(frac * 100)}%`;
}

// Q12の回答：境界フェード（クリック音対策）は検品画面のスイッチで切り替え、プロジェクトJSONに保存する
$("chkFade").onchange = (e) => {
  S.project.project.audioJoin.boundaryCrossfade.enabled = e.target.checked;
  if (S.qc) S.qcStale = true;
  scheduleSave(); renderQc();
};
$("btnCancel").onclick = () => { engine?.cancel(); engine = null; };

$("btnExport").onclick = () => runExport();
export async function runExport() {
  const bl = QC.exportBlockers(S); if (bl.length || S.exporting) return;
  S.exporting = true; output = null; $("outWrap").hidden = true; $("btnExport").disabled = true; $("btnCancel").hidden = false;
  $("exportResult").textContent = "";
  await flushSave(); // Q13の回答：書き出しの開始前に即時保存
  const p = S.project;
  exportLog = [`書き出し開始 ${new Date().toISOString()}`, `プロジェクト ${p.project.id}`, `音声ビットレートの指定：${AUDIO_BITRATE}bps（-b:a ${AUDIO_BITRATE}）`,
    `audio.gainDb：セグメントへ適用済みの値の記録として扱い、アプリでは適用しません（Q11の回答）。値：${p.cuts.map(c => `${c.id}=${c.audio.gainDb}`).join(" ")}`];
  const step = (s) => { exportLog.push(`[${new Date().toISOString()}] ${s}`); progress(s, null); };
  const t0 = performance.now();
  step(queued.size ? "再レンダリングの完了を待っています" : "ffmpeg.wasm を準備しています（初回は約31MBを取得します）");
  try {
    QC.invalidateOnExport(p.qcAcknowledgements); // 第3.3章：書き出しの再実行で失効
    await withEngine((eng) => exportWith(eng, p, step, t0));
  } catch (e) {
    output = null; // 部分ファイルは完成品として扱わない（第6.4章）
    if (engine && !(e instanceof CancelledError)) await engine.del("out.mp4").catch(() => {});
    await flushSave();
    const msg = e instanceof CancelledError ? "書き出しをキャンセルしました。途中のファイルは破棄しました。"
      : /memory|out of bounds|OOM|allocation/i.test(String(e?.message)) ? "メモリが足りず、書き出しに失敗しました。途中のファイルは破棄しました。作業は自動保存しました。"
      : `書き出しに失敗しました：${e.message}。途中のファイルは破棄しました。`;
    exportLog.push(`失敗：${e?.stack ?? e}`);
    if (e.trimChecks) S.qc = { items: [{ id: "segment-param-mismatch", checkId: `segment-param-mismatch-${e.trimChecks.at(-1).cutId}`, hard: true, status: "fail", detail: e.message }], ex: null, at: new Date().toISOString() };
    $("exportResult").textContent = msg; progress(msg, 0);
    if (e instanceof CancelledError) engine = null;
  }
  S.exporting = false; $("btnCancel").hidden = true;
  scheduleSave(); renderQc(); syncRenders();
}
async function exportWith(eng, p, step, t0) {
  eng.log = [];
  eng.onProgress = (x) => { if (x >= 0 && x <= 1) $("progBar").style.width = `${Math.round(x * 100)}%`; };
  const items = [];
  const written = new Set();
  let k = 0;
  for (const c of p.cuts) items.push({ id: c.id, path: c.segmentFinal.path, inF: c.trimInFrame, outF: c.trimOutFrame, segFrames: c.segmentDurationFrames, nr: c.needsRerender });
  items.push({ id: "summary", path: p.summaryScreen.segmentFinal.path, inF: 0, outF: p.summaryScreen.durationFrames, segFrames: p.summaryScreen.durationFrames, nr: p.summaryScreen.needsRerender });
  // needsRerender のものは、再レンダリング結果（segmentFinal 相当）を使う。未完了・古い場合はここで再レンダリングする
  const renderChecks = [];
  for (const it of items) {
    if (!it.nr) continue;
    if (!renderFresh(it.id)) { step(`再レンダリング：${it.id}（segmentBase から）`); await doRender(eng, it.id); }
    const r = S.renders[it.id];
    if (!r || r.status !== "ok") throw new Error(`${it.id} の再レンダリングに失敗しました`);
    renderChecks.push({ cutId: it.id, reasons: r.reasons });
    exportLog.push(`  再レンダリング結果を使用：${it.id}（照合1〜3 ${r.reasons.length ? "不一致" : "一致"}）`);
    if (r.reasons.length) throw Object.assign(new Error(`アプリ内の再エンコード結果が固定表と一致しません（${it.id}：${r.reasons.join("／")}）。書き出しを中止しました`), { trimChecks: renderChecks });
    it.mem = r.u8;
  }
  step("ffmpeg.wasm の準備ができました");
  for (const it of items) {
    it.file = `in_${String(k++).padStart(2, "0")}.mp4`;
    step(`セグメントを準備中：${it.mem ? `${it.id}（再レンダリング結果）` : it.path}`);
    const u8 = it.mem ?? await S.zip.read(it.path);
    it.bytes = u8.length;
    await eng.write(it.file, u8);
    written.add(it.file);
  }
  // トリム再エンコード（第2.3章）と、生成直後の照合1〜3（第6.1章）
  const trimChecks = [...renderChecks];
  for (const it of items) {
    const actual = it.mem ? it.segFrames : (S.links[it.id]?.files?.final?.frames ?? it.segFrames);
    if (it.inF === 0 && it.outF === actual) continue;
    step(`トリム再エンコード：${it.id}（${it.inF}→${it.outF}フレーム）`);
    it.trimmedFile = `trim_${it.file}`;
    const bytes = await eng.trimReencode(it.file, it.inF, it.outF, it.trimmedFile);
    it.bytes = bytes.length;
    written.add(it.trimmedFile);
    const an = analyze(bytes);
    const reasons = checkOne(an, S.reference);
    if (an.v?.sampleCount !== it.outF - it.inF) reasons.push(`フレーム数 ${an.v?.sampleCount}（指定 ${it.outF - it.inF}）`);
    trimChecks.push({ cutId: it.id, reasons });
    exportLog.push(`  照合1〜3：${reasons.length ? "不一致 " + reasons.join("／") : "一致"}`);
    if (reasons.length) throw Object.assign(new Error(`アプリ内の再エンコード結果が固定表と一致しません（${it.id}：${reasons.join("／")}）。書き出しを中止しました`), { trimChecks });
  }
  const fade = p.project.audioJoin.boundaryCrossfade.enabled;
  exportLog.push(`境界フェード：${fade ? "有効（各境界 フェードアウト15ms＋フェードイン15ms）" : "無効（既定）"}`);
  const r = await eng.export({ items, fade }, "out.mp4", step);
  step("書き出しファイルを検査しています");
  const ins = await eng.inspect("out.mp4");
  const headYavg = await eng.headLuma("out.mp4", QC.BLACK_HEAD_FRAMES);
  const frames = []; let acc = 0;
  for (const c of p.cuts) { const d = QC.displayFrames(c); if (QC.stillTarget(c)) frames.push(acc, acc + Math.floor(d / 2), acc + d - 1); acc += d; }
  const grabs = frames.length ? await eng.grabGray("out.mp4", [...new Set(frames)].sort((a, b) => a - b)) : new Map();
  const bytes = await eng.read("out.mp4");
  for (const f of [...written, "out.mp4", "list.ffconcat"]) await eng.del(f);
  const info = mp4info(bytes);
  const a = info.tracks.find(t => t.type === "audio");
  const measuredKbps = a ? a.totalSampleBytes * 8 / (a.durationMs / 1000) / 1000 : null;
  const usedSegmentBytes = items.reduce((s, x) => s + x.bytes, 0);
  const ex = { info, bytes: bytes.length, ...ins, headYavg, grabs, usedSegmentBytes, trimChecks, measuredKbps, loudnorm: r };
  output = new Blob([bytes], { type: "video/mp4" });
  exportLog.push(`書き出し完了 ${Math.round(performance.now() - t0)}ms／${bytes.length.toLocaleString()}バイト（連結に使ったセグメント合計 ${usedSegmentBytes.toLocaleString()}バイト）`,
    `音声の実測平均ビットレート：${measuredKbps?.toFixed(1)}kbps（表示のみ。合否には使いません）`,
    `loudnorm：1パス目 ${r.measured.input_i} LUFS → 2パス目 ${r.normalizationType ?? "不明"}`,
    `デコード後の音声実長 ${ins.audioDecodedMs.toFixed(1)}ms`, `先頭${QC.BLACK_HEAD_FRAMES}フレームの平均輝度：${headYavg.map(v => v.toFixed(1)).join(" ")}`,
    "", "---- 再レンダリングの記録 ----", ...renderLog, "", "---- ffmpeg ログ ----", ...eng.log);
  S.qc = { items: QC.buildQc(S, ex), ex, at: new Date().toISOString() };
  S.qcStale = false; S.delivered = null;
  $("exportResult").textContent = `書き出しました（${(Math.round(performance.now() - t0) / 1000).toFixed(1)}秒、${(bytes.length / 1e6).toFixed(1)}MB）。音声ビットレート：指定 ${AUDIO_BITRATE}／実測 ${measuredKbps?.toFixed(1)}kbps（表示のみ）`;
  $("outVideo").src = URL.createObjectURL(output); $("outWrap").hidden = false;
  progress("完了", 1);
}
$("btnShareOut").onclick = async () => {
  if (!output) return;
  const name = `${S.project.project.id}_${new Date().toISOString().slice(0, 10)}.mp4`;
  const file = new File([output], name, { type: "video/mp4" });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch {} }
  download(output, name);
};
$("btnSaveLog").onclick = () => download(new Blob([exportLog.join("\n")], { type: "text/plain" }), `export_log_${S.project.project.id}.txt`);

// ---------------- 起動：異常終了の検出と復旧（第4.4章、第6.3章） ----------------
async function boot() {
  const crashed = Store.markRunning();
  let gens = [];
  try { gens = (await Store.listGenerations()).filter(g => g.confirmed); } catch (e) { console.error(e); }
  if (gens.length) renderDrafts(gens);
  show("select");
  if (crashed && gens.length) {
    const a = await dialog(`<p><b>前回の作業を復旧しますか？</b></p><p class="muted">前回は正常に終了しませんでした。自動保存（下書き）の世代から選んで復旧できます。</p>${gensHtml(gens)}`,
      [["復旧しない", "no"], ...gens.slice(0, 5).map((g, i) => [`${i + 1}を復旧`, `g${g.seq}`, i === 0 ? "primary" : ""])]);
    if (a?.startsWith("g")) restoreGen(gens.find(g => `g${g.seq}` === a));
  }
}
const gensHtml = (gens) => gens.slice(0, 5).map((g, i) => `<div class="gen"><span>${i + 1}. ${new Date(g.savedAt).toLocaleString("ja-JP")}</span><span>カット ${g.cutCount}件／総尺 ${(g.totalFrames / 30).toFixed(2)}秒</span></div>`).join("");
function renderDrafts(gens) {
  $("draftCard").hidden = false;
  $("draftList").innerHTML = gens.slice(0, 5).map((g, i) => `<div class="gen"><span>${new Date(g.savedAt).toLocaleString("ja-JP")}<br><span class="muted">${esc(g.snapshot.project.project.title)}／カット ${g.cutCount}件／総尺 ${(g.totalFrames / 30).toFixed(2)}秒</span></span><button data-gen="${g.seq}">この世代で再開</button></div>`).join("");
  $("draftList").querySelectorAll("button[data-gen]").forEach(b => b.onclick = () => restoreGen(gens.find(g => g.seq === +b.dataset.gen)));
}
function restoreGen(g) {
  const p = g.snapshot.project;
  S.pending = p; S.pendingSource = `下書き（${new Date(g.savedAt).toLocaleString("ja-JP")}）`; S.conversions = [];
  startProject(structuredClone(p), { unlinked: true });
  showReport({ title: S.pendingSource, unlinked: true });
  show("edit");
}
boot();
