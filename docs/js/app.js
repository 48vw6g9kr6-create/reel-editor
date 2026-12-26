// リール仕上げエディタ 本体（仕様書 v1.4：v1.3統合版＋変更14〜19）
import { openZip } from "./zipread.js";
import { loadProjectJson, serializeProject, cutSpans } from "./schema.js";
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
  project: null,           // 作業中のプロジェクト（schemaVersion 4）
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
  selBand: null,           // 選択中のテロップ帯のID（v1.4 操作4）
  pendingBand: null,       // 追加中の帯（文の確定前。空のまま確定したら作らない：変更19）
  baseline: null,          // 受け渡しZIPの project.json での帯の掛かり方（cutId -> {trimIn, trimOut, iv}）。segmentFinal はこの状態で焼き込まれている（Q18）
  seekTl: null,            // 停止中のプレビューで表示するタイムライン上のフレーム（帯の選択時）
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
    $("zipStatus").textContent = `ZIPを開きました：${f.name}（${zip.names().length}ファイル、${Math.round(performance.now() - t0)}ms）`;
    if (unlinked) return await linkDraftWithZip(zip, f.name, f, false);
    S.zip = zip; S.zipName = f.name; S.zipBlob = f; S.zipStored = false;
    let proj, conv = [], source;
    {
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
  if (conversions.length) h += li("warn", "変換前の元ファイルは変更していません。保存は schemaVersion 4 で、別名のファイルとして書き出します");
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

// ---------------- 受け渡しZIPの保存と、下書きへのリンク（2026-12-26 本人の回答による変更） ----------------
// ・リンクできた受け渡しZIPを iPhone 内（IndexedDB）に1つ保存し、下書きの再開時に自動でリンクする。照合は毎回行う（仕様2.5の変更）
// ・下書きと別の受け渡しZIPだった場合は、はっきり伝えて「このZIPで新しく始める」「やめる」を選んでもらう（照合の基準 Q15・T-14 は変えない）
function saveZipLater(proj) {
  if (!S.zipBlob || S.zipStored) return;
  const blob = S.zipBlob, name = S.zipName;
  S.zipStored = true;
  Store.saveZip(blob, name, proj.project.id)
    .then(() => { $("zipSaved").textContent = `受け渡しZIP（${name}）をiPhone内に保存しました。下書きから再開するとき、自動でリンクします`; })
    .catch((e) => { S.zipStored = false; $("zipSaved").textContent = `受け渡しZIPをiPhone内に保存できませんでした（${e?.name || e}）。再開するときは、もう一度ZIPを選んでください`; });
}
// 下書きとZIPが別物かどうか（ファイルの有無と大きさ、プロジェクトIDで判定。中身の照合は linkProject で行う）
async function draftZipMismatch(draft, zip) {
  const why = [];
  let zproj = null;
  try { if (zip.has("project.json")) { const r = loadProjectJson(new TextDecoder().decode(await zip.read("project.json"))); if (r.ok) zproj = r; } } catch {}
  if (zproj && zproj.project.project.id !== draft.project.id) why.push(`プロジェクトが違います（下書き：${draft.project.id}／ZIP：${zproj.project.project.id}）`);
  let missing = 0, differ = 0;
  for (const r of refsOf(draft)) {
    if (!zip.has(r.ref.path)) missing++;
    else if (zip.entry(r.ref.path).size !== r.ref.sizeBytes) differ++;
  }
  if (missing) why.push(`下書きが使うセグメントのうち ${missing} 本がZIPにありません`);
  if (differ) why.push(`下書きが使うセグメントのうち ${differ} 本の大きさが違います（中身の違うファイルです）`);
  return { why, zproj };
}
async function linkDraftWithZip(zip, name, blob, fromStore) {
  const draft = S.project;
  const { why, zproj } = await draftZipMismatch(draft, zip);
  if (why.length) {
    const where = fromStore ? "iPhone内に保存した受け渡しZIP" : "選んだ受け渡しZIP";
    const canNew = !!zproj;
    const a = await dialog(`<p><b>この下書きは、${where}（${esc(name)}）とは別の受け渡しZIPから作られています。</b></p><ul>${why.map(w => `<li>${esc(w)}</li>`).join("")}</ul>` +
      (canNew ? `<p>このZIPで新しく始めますか？ 今の下書きは、下書きの一覧に「残した下書き」として残ります。</p>` : `<p>このZIPには読み込める project.json がないため、新しく始めることもできません。</p>`) +
      `<p class="muted">下書きを続けるには、下書きを作ったときの受け渡しZIPを選んでください。</p>`,
      canNew ? [["やめる", "no"], ["このZIPで新しく始める", "new", "primary"]] : [["閉じる", "no"]]);
    if (a !== "new") {
      S.zip = null; S.zipName = null;
      $("zipStatus").textContent = `${where}（${name}）は下書きと別のZIPのため、リンクしませんでした。下書きを作ったときの受け渡しZIPを選んでください`;
      return;
    }
    await Store.pinLatest().catch(() => {});
    S.zip = zip; S.zipName = name; S.zipBlob = blob; S.zipStored = fromStore;
    await linkProject(zproj.project, zproj.conversions, "受け渡しZIPの project.json");
    refreshDrafts();
    return;
  }
  S.zip = zip; S.zipName = name; S.zipBlob = blob; S.zipStored = fromStore;
  if (fromStore) $("zipStatus").textContent = `iPhone内に保存した受け渡しZIP（${name}）でリンクしています…`;
  await linkProject(draft, S.conversions, S.pendingSource);
}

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
  S.baseline = await zipBaseline(zip);
  $("zipStatus").textContent = `照合が終わりました（${refs.length}ファイル）`;
  saveZipLater(proj);
  const keepState = S.project && S.project.project.id === proj.project.id && S.project === proj;
  if (!keepState) startProject(structuredClone(proj), {});
  S.pending = null;
  const nr = [...proj.cuts.filter(c => c.needsRerender).map(c => c.id), ...(proj.summaryScreen.needsRerender ? ["まとめ画面"] : [])];
  if (nr.length) infos.push(`needsRerender のカットを segmentBase から再レンダリングして復元します：${nr.join("、")}`);
  showReport({ conversions, warnings, infos, blocks, title: source, fp });
  renderTimeline();
  syncRenders();
}
// 受け渡しZIPの project.json（v4へ変換したもの）での、各カットへの帯の掛かり方（Q18）。
// segmentFinal はこの状態で焼き込まれているため、これと違うカットだけを再レンダリングする
async function zipBaseline(zip) {
  try {
    const r = loadProjectJson(new TextDecoder().decode(await zip.read("project.json")));
    if (!r.ok) return null;
    const m = new Map(), { spans } = cutSpans(r.project.cuts);
    for (const c of r.project.cuts) m.set(c.id, { trimIn: c.trimInFrame, trimOut: c.trimOutFrame, iv: JSON.stringify(intervalsOf(c, spans.get(c.id), r.project.telopBands)) });
    return m;
  } catch { return null; }
}
// カットに掛かる帯の区間（セグメントのフレーム番号。表示区間で切り詰める）。[{text, s, e}]
export function intervalsOf(c, sp, bands) {
  const out = [];
  for (const b of bands) {
    const s = Math.max(b.startFrame, sp.start), e = Math.min(b.endFrame, sp.end);
    if (s < e) out.push({ text: b.text, s: c.trimInFrame + s - sp.start, e: c.trimInFrame + e - sp.start });
  }
  return out.sort((a, b) => a.s - b.s);
}
const spansNow = () => cutSpans(S.project.cuts);
function curIntervals(c) { const sp = spansNow().spans.get(c.id); return sp ? intervalsOf(c, sp, S.project.telopBands) : []; }
// Q18の回答：帯の掛かり方が受け渡し時と変わったカットは再レンダリングする（帯が外れたカットを含む）。
// トリムを変えたカットは、帯が掛かっている（または受け渡し時に掛かっていた）場合、焼き込み位置がずれるため再レンダリングする
export function bandNeed(c) {
  if (!S.baseline) return !!S.zip; // 受け渡し時の状態が分からない場合は、安全側（再レンダリング）に倒す
  const b0 = S.baseline.get(c.id); if (!b0) return true;
  const cur = JSON.stringify(curIntervals(c));
  const trimChanged = b0.trimIn !== c.trimInFrame || b0.trimOut !== c.trimOutFrame;
  if (trimChanged && (cur !== "[]" || b0.iv !== "[]")) return true;
  return cur !== b0.iv;
}
S.bandNeed = (id) => bandNeed(itemOf(id));

// 照合用に必要な値だけを残す（サンプル表などを保持しない）
function slimTrack(t) {
  if (!t) return null;
  const { sampleSizes, chunkOffsets, syncSamples, ...rest } = t;
  return { ...rest, syncSamples: syncSamples ? syncSamples.slice(0, 2) : syncSamples };
}

function startProject(p, { unlinked }) {
  S.project = p; S.selected = p.cuts[0]?.id ?? "summary"; S.selBand = null; S.pendingBand = null; S.seekTl = null;
  if (unlinked) S.baseline = null;
  S.hist = [snap()]; S.hidx = 0; S.qc = null; S.qcStale = false; S.delivered = null; S.renders = {};
  if (unlinked) { S.links = {}; S.zip = null; }
  thumbCache.clear(); revokeAll();
  scheduleSave(true);
}

// ---------------- 履歴（第4.4章：スナップショット方式、最大100手） ----------------
const snap = () => JSON.stringify({ cuts: S.project.cuts, summaryScreen: S.project.summaryScreen, telopBands: S.project.telopBands });
function commit() {
  // 帯の掛かり方が受け渡し時と変わったカットに needsRerender を立てる（再開時の復元にも使う）
  if (S.baseline) for (const c of S.project.cuts) if (!c.needsRerender && bandNeed(c)) c.needsRerender = true;
  const s = snap();
  if (S.hist[S.hidx] === s) return;
  S.hist = S.hist.slice(0, S.hidx + 1); S.hist.push(s);
  if (S.hist.length > HISTORY_MAX + 1) S.hist.shift();
  S.hidx = S.hist.length - 1;
  afterChange();
}
function restoreSnap(s) { const o = JSON.parse(s); S.project.cuts = o.cuts; S.project.summaryScreen = o.summaryScreen; S.project.telopBands = o.telopBands; }
$("btnUndo").onclick = () => { S.pendingBand = null; if (S.hidx > 0) { S.hidx--; restoreSnap(S.hist[S.hidx]); afterChange(); } };
$("btnRedo").onclick = () => { S.pendingBand = null; if (S.hidx < S.hist.length - 1) { S.hidx++; restoreSnap(S.hist[S.hidx]); afterChange(); } };
function afterChange() {
  if (S.qc) S.qcStale = true;
  if (S.selBand && !bandOf(S.selBand)) S.selBand = null;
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
// v1.4：帯はタイムライン座標で動かすため、カットの幅はフレーム数に比例させる（最小幅は設けない）
const PX_PER_FRAME = 3;
S.PX = PX_PER_FRAME;
const bandOf = (id) => S.project.telopBands.find(b => b.id === id);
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
  const sl = tl.scrollLeft;
  tl.innerHTML = `<div class="tlinner"><div class="lane" id="bandLane"></div><div class="cliprow" id="clipRow"></div></div>`;
  const row = $("clipRow");
  const p = S.project;
  for (const c of p.cuts) {
    const d = document.createElement("div");
    const fr = QC.displayFrames(c);
    d.className = "clip" + (S.selected === c.id && !S.selBand ? " sel" : "") + (linkBad(c.id) ? " missing" : "");
    d.style.width = `${fr * PX_PER_FRAME}px`;
    d.dataset.id = c.id;
    const flags = [];
    if (linkMissing(c.id)) flags.push(`<span class="flag bad">欠落</span>`);
    else if (linkBad(c.id)) flags.push(`<span class="flag bad">不一致</span>`);
    if (needsRender(c.id)) flags.push(renderFlag(c.id));
    d.innerHTML = `<span class="lbl">${esc(c.id)}</span>${flags.join("")}<span class="frm">${fr}f / ${QC.fmtMs(fr)}ms</span><div class="h l"></div><div class="h r"></div>`;
    thumbUrl(c.thumbnail).then(u => { if (u) d.style.backgroundImage = `url(${u})`; });
    row.appendChild(d);
    bindClip(d, c);
  }
  const s = document.createElement("div");
  s.className = "clip summary" + (S.selected === "summary" ? " sel" : "") + (linkBad("summary") ? " missing" : "");
  s.style.width = `${p.summaryScreen.durationFrames * PX_PER_FRAME}px`;
  s.innerHTML = `<span class="lbl">まとめ</span>${linkBad("summary") ? `<span class="flag bad">${linkMissing("summary") ? "欠落" : "不一致"}</span>` : ""}${p.summaryScreen.needsRerender ? renderFlag("summary") : ""}<span class="frm">${p.summaryScreen.durationFrames}f（固定）</span>`;
  s.onclick = () => select("summary");
  row.appendChild(s);
  renderLane();
  tl.scrollLeft = sl;
  const total = p.cuts.reduce((a, c) => a + QC.displayFrames(c), 0) + p.summaryScreen.durationFrames;
  $("tlTotal").textContent = `カット ${p.cuts.length}件＋まとめ画面／総尺 ${total}f（${(total / 30).toFixed(2)}秒）／テロップ帯 ${p.telopBands.length}本`;
}

// 再生中にカット・帯を選んだら、再生を止めてから選択する（2026-12-08 本人の回答「止めて選択」）
function select(id) { if (play.playing) pausePreview(); if (S.selected !== id || S.selBand || S.pendingBand) { S.selected = id; S.selBand = null; S.pendingBand = null; S.seekTl = null; renderEdit(); } }

// ---------------- テロップ帯（v1.4 操作4・変更19） ----------------
// カットの列の上に帯のレーンを1本置く。帯はタイムライン座標（フレーム単位）で動かす
function renderLane() {
  const lane = $("bandLane"); if (!lane) return;
  lane.style.width = `${spansNow().total * PX_PER_FRAME}px`;
  lane.innerHTML = "";
  for (const b of [...S.project.telopBands, ...(S.pendingBand ? [S.pendingBand] : [])]) {
    const pend = b === S.pendingBand;
    const el = document.createElement("div");
    el.className = "band" + (S.selBand === b.id || pend ? " sel" : "") + (!pend && QC.bandWarn(b) ? " warn" : "") + (pend ? " pending" : "");
    el.dataset.id = b.id;
    el.innerHTML = `<span class="bt">${esc(b.id)} ${esc(b.text.replace(/\r?\n/g, " ") || "（入力中）")}</span><div class="bh l"></div><div class="bh r"></div>`;
    placeBand(el, b);
    lane.appendChild(el);
    if (!pend) bindBand(el, b.id);
  }
}
function placeBand(el, b) {
  el.style.left = `${b.startFrame * PX_PER_FRAME}px`;
  el.style.width = `${(b.endFrame - b.startFrame) * PX_PER_FRAME}px`;
  el.title = `${b.id}：${b.startFrame}〜${b.endFrame}f（${QC.fmtMs(b.startFrame)}〜${QC.fmtMs(b.endFrame)}ms）`;
  el.classList.toggle("warn", !el.classList.contains("pending") && QC.bandWarn(b));
}
const cutAt = (f) => { for (const [id, sp] of spansNow().spans) if (f >= sp.start && f < sp.end) return id; return S.project.cuts.at(-1)?.id ?? "summary"; };
export function selectBand(id) {
  const b = bandOf(id); if (!b) return;
  if (play.playing) pausePreview();
  S.selBand = id; S.pendingBand = null; S.selected = cutAt(b.startFrame); S.seekTl = b.startFrame;
  renderEdit();
}
// 帯の移動・伸縮（mode：move／start／end）。隣の帯の端と、カットの範囲（0〜総フレーム数）で止まる。戻り値 { stopped: 理由 }
export function setBand(id, mode, value) {
  const sorted = [...S.project.telopBands].sort((a, b) => a.startFrame - b.startFrame);
  const i = sorted.findIndex(b => b.id === id), b = sorted[i];
  if (!b) return { stopped: null };
  const prev = sorted[i - 1], next = sorted[i + 1], total = spansNow().total;
  const lo = prev ? prev.endFrame : 0, hi = next ? next.startFrame : total, len = b.endFrame - b.startFrame;
  const at = (nb, edge) => nb ? `隣の帯 ${nb.id}（${nb.startFrame}〜${nb.endFrame}f）の端で止まりました。帯同士は重ねられません` : edge;
  const L = "タイムラインの先頭（0フレーム）で止まりました";
  const Rr = `カットの範囲の終わり（${total}フレーム）で止まりました。まとめ画面には帯を掛けられません`;
  const MIN = "帯は1フレームより短くできません";
  let stopped = null;
  if (mode === "move") {
    let s = value;
    if (s < lo) { s = lo; stopped = at(prev, L); }
    if (s + len > hi) { s = hi - len; stopped = at(next, Rr); }
    b.startFrame = s; b.endFrame = s + len;
  } else if (mode === "start") {
    let s = value;
    if (s < lo) { s = lo; stopped = at(prev, L); }
    if (s > b.endFrame - 1) { s = b.endFrame - 1; stopped = MIN; }
    b.startFrame = s;
  } else {
    let e = value;
    if (e > hi) { e = hi; stopped = at(next, Rr); }
    if (e < b.startFrame + 1) { e = b.startFrame + 1; stopped = MIN; }
    b.endFrame = e;
  }
  return { stopped };
}
// 帯の移動・伸縮の確定（1手）。帯に紐づく確認済み記録を失効させる（変更17）
function finishBand(id) {
  const before = JSON.parse(S.hist[S.hidx]).telopBands.find(x => x.id === id), b = bandOf(id);
  if (before && b && (before.startFrame !== b.startFrame || before.endFrame !== b.endFrame)) {
    const same = before.endFrame - before.startFrame === b.endFrame - b.startFrame;
    QC.invalidateBand(S.project.qcAcknowledgements, id, same ? "move" : "resize");
  }
  S.selBand = id; S.selected = cutAt(b.startFrame); S.seekTl = b.startFrame;
  commit(); renderEdit();
}
function bandMsg(b) {
  const len = b.endFrame - b.startFrame;
  $("previewMsg").textContent = `帯 ${b.id}：${b.startFrame}〜${b.endFrame}f（${QC.fmtMs(b.startFrame)}〜${QC.fmtMs(b.endFrame)}ms）／長さ ${len}f（${QC.fmtMs(len)}ms）`;
}
function bindBand(el, id) {
  const grab = (target, mode) => target.addEventListener("pointerdown", (e) => {
    e.preventDefault(); e.stopPropagation();
    target.setPointerCapture(e.pointerId);
    // Q27の回答：帯のドラッグ中は再生を止める（第4.3章）
    pausePreview();
    const b = bandOf(id), x0 = e.clientX, v0 = mode === "end" ? b.endFrame : b.startFrame;
    let moved = false;
    const mv = (ev) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4) return;
      moved = true;
      const r = setBand(id, mode, v0 + Math.round((ev.clientX - x0) / PX_PER_FRAME));
      if (r.stopped) tip(r.stopped);
      placeBand(el, b); bandMsg(b);
    };
    const up = () => {
      target.removeEventListener("pointermove", mv); target.removeEventListener("pointerup", up); target.removeEventListener("pointercancel", up);
      if (!moved) return selectBand(id);
      finishBand(id);
    };
    target.addEventListener("pointermove", mv); target.addEventListener("pointerup", up); target.addEventListener("pointercancel", up);
  });
  grab(el, "move"); grab(el.querySelector(".bh.l"), "start"); grab(el.querySelector(".bh.r"), "end");
}
// 帯の追加（変更19）：選択中のカット（なければ先頭のカット）の表示区間で、既存の帯と重ならない最初の空き位置に、66フレーム（空きが短ければその長さ）
export function addBand() {
  const p = S.project; if (!p || !p.cuts.length) return { added: false };
  const c = itemOf(S.selected) ?? p.cuts[0];
  const sp = spansNow().spans.get(c.id);
  let pos = sp.start, gapEnd = sp.end;
  for (const b of [...p.telopBands].sort((a, b) => a.startFrame - b.startFrame)) {
    if (b.endFrame <= pos) continue;
    if (b.startFrame >= sp.end) break;
    if (b.startFrame > pos) { gapEnd = Math.min(b.startFrame, sp.end); break; }
    pos = b.endFrame;
    if (pos >= sp.end) break;
  }
  if (pos >= sp.end) { tip("このカットには帯を追加できません。別のカットを選んでください"); return { added: false }; }
  const used = new Set(p.telopBands.map(b => b.id));
  let n = 1; while (used.has(`b${String(n).padStart(2, "0")}`)) n++;
  const len = Math.min(66, gapEnd - pos);
  S.pendingBand = { id: `b${String(n).padStart(2, "0")}`, text: "", startFrame: pos, endFrame: pos + len, position: "bottom", align: "left", anchorCutId: c.id };
  if (play.playing) pausePreview();
  S.selBand = null; S.selected = c.id; S.seekTl = pos;
  renderEdit();
  return { added: true, band: S.pendingBand };
}
$("btnAddBand").onclick = () => { pausePreview(); addBand(); };
function confirmPending(text) {
  const b = S.pendingBand; S.pendingBand = null;
  if (!b) return;
  if (!text.trim()) { tip("文が空のため、帯は作りませんでした"); renderEdit(); return; }
  b.text = text;
  QC.invalidateBand(S.project.qcAcknowledgements, b.id, "add");
  S.project.telopBands.push(b); S.project.telopBands.sort((x, y) => x.startFrame - y.startFrame);
  S.selBand = b.id;
  commit();
}
export function setBandText(id, text) {
  const b = bandOf(id); if (!b || b.text === text) return;
  if (!text.trim()) return deleteBand(id, true); // Q23の回答：既存の帯の文を空にしたら、帯を削除する（アンドゥで復旧できる）
  b.text = text;
  QC.invalidateBand(S.project.qcAcknowledgements, id, "text");
  commit();
}
// 帯の削除（変更19）：確認ダイアログは出さない。アンドゥで復旧できる
export function deleteBand(id, emptied) {
  if (!bandOf(id)) return;
  S.project.telopBands = S.project.telopBands.filter(b => b.id !== id);
  QC.invalidateBand(S.project.qcAcknowledgements, id, "delete");
  if (S.selBand === id) S.selBand = null;
  commit();
  tip(`${emptied ? "文が空になったため、" : ""}帯 ${id} を削除しました（元に戻すで復旧できます）`);
}
// Q19・Q26の回答：カットの並べ替え・削除・トリムで、帯は anchorCutId のカットと同じだけ平行移動する。
// anchorCutId のカットが削除されたら帯も削除する。重なり・範囲外になる場合は、前の帯の終わりを詰める。1フレーム未満になる場合は操作を止める
function followBands(oldCuts) {
  const old = cutSpans(oldCuts).spans, { spans: nw, total } = spansNow();
  const removed = [], xs = [];
  for (const b of S.project.telopBands) {
    const n = nw.get(b.anchorCutId), o = old.get(b.anchorCutId);
    if (!n) { removed.push(b); continue; }
    const d = o ? n.start - o.start : 0, s0 = b.startFrame + d, e0 = b.endFrame + d;
    xs.push({ b, s0, e0, s: Math.max(0, s0), e: Math.min(total, e0) });
  }
  xs.sort((x, y) => x.s - y.s || x.s0 - y.s0);
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i], nx = xs[i + 1];
    x.why = [];
    if (x.s0 < 0) x.why.push("タイムラインの先頭より前に出るため");
    if (x.e0 > total) x.why.push(`カットの範囲の終わり（${total}フレーム）を超えるため`);
    if (nx && x.e > nx.s) { x.e = nx.s; x.why.push(`次の帯 ${nx.b.id} と重なるため`); }
    if (x.e - x.s < 1) return { error: `この操作をすると、帯 ${x.b.id}「${x.b.text}」が1フレーム未満になります（${x.why.join("、") || "範囲外"}）。操作を止めました` };
  }
  const notes = [], acks = S.project.qcAcknowledgements;
  for (const x of xs) {
    const l0 = x.b.endFrame - x.b.startFrame, l1 = x.e - x.s;
    if (x.s !== x.b.startFrame || x.e !== x.b.endFrame) QC.invalidateBand(acks, x.b.id, l0 === l1 ? "move" : "resize");
    if (l0 !== l1) notes.push(`帯 ${x.b.id}：長さ ${l0}f → ${l1}f に詰めました（${x.b.startFrame}〜${x.b.endFrame}f → ${x.s}〜${x.e}f。${x.why.join("、")}）`);
    x.b.startFrame = x.s; x.b.endFrame = x.e;
  }
  for (const b of removed) {
    QC.invalidateBand(acks, b.id, "delete");
    notes.push(`帯 ${b.id}「${b.text}」：対応するカット ${b.anchorCutId} が削除されたため、帯も削除しました`);
  }
  S.project.telopBands = xs.map(x => x.b);
  if (S.selBand && !bandOf(S.selBand)) S.selBand = null;
  return { notes };
}
// カット操作のあとに帯を追従させる。止めた場合は操作前の状態へ戻す
function applyCutOp() {
  const r = followBands(JSON.parse(S.hist[S.hidx]).cuts);
  if (r.error) {
    restoreSnap(S.hist[S.hidx]); renderEdit();
    dialog(`<p>${esc(r.error)}</p>`, [["OK"]]);
    return false;
  }
  // Q26の回答：詰めた帯（と削除した帯）を表示する。操作を妨げないよう、タイムラインの下に次のカット操作まで表示する
  const nb = $("bandNotice");
  nb.hidden = !r.notes.length;
  nb.innerHTML = r.notes.length ? `カットの操作に合わせて、テロップ帯を変更しました（元に戻すで復旧できます）<ul>${r.notes.map(n => `<li>${esc(n)}</li>`).join("")}</ul>` : "";
  return true;
}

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
  const clips = [...$("clipRow").querySelectorAll(".clip:not(.summary)")].filter(c => c.dataset.id !== movingId);
  let i = 0; for (const c of clips) { const r = c.getBoundingClientRect(); if (x > r.left + r.width / 2) i++; }
  return i;
}
function markDrop(i) {
  clearDrop();
  const clips = [...$("clipRow").querySelectorAll(".clip:not(.summary):not(.dragging)")];
  const m = document.createElement("div"); m.className = "dropmark";
  $("clipRow").insertBefore(m, clips[i] ?? $("clipRow").querySelector(".clip.summary"));
}
const clearDrop = () => $("timeline").querySelectorAll(".dropmark").forEach(m => m.remove());

export function reorder(id, to) {
  const cuts = S.project.cuts; const from = cuts.findIndex(c => c.id === id);
  if (from < 0) return;
  const [c] = cuts.splice(from, 1); cuts.splice(Math.max(0, Math.min(to, cuts.length)), 0, c);
  if (!applyCutOp()) return;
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
    if (!applyCutOp()) return;
    QC.invalidateCut(S.project.qcAcknowledgements, c.id, "trim");
    clampZoom(c, true);
  }
  commit();
}
function renderTimelineLight(c) {
  const el = $("timeline").querySelector(`.clip[data-id="${c.id}"]`);
  if (!el) return;
  const fr = QC.displayFrames(c);
  el.style.width = `${fr * PX_PER_FRAME}px`;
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

function renderBandDetail(d) {
  const pend = S.pendingBand, b = pend ?? bandOf(S.selBand);
  const len = b.endFrame - b.startFrame, rate = QC.telopRate(b);
  const under = QC.cutsUnder(S.project.cuts, b);
  const btn = (k) => pend ? "" : `<button data-b="${k},-1">−1f</button><button data-b="${k},1">＋1f</button>`;
  d.innerHTML = `<h3>テロップ帯 ${esc(b.id)}${pend ? " <span class=\"muted\">追加中：文を入力して確定してください（空のままなら作りません）</span>" : ""}</h3>
    <div class="row">開始 ${b.startFrame}f（${QC.fmtMs(b.startFrame)}ms）${btn("start")}</div>
    <div class="row">終了 ${b.endFrame}f（${QC.fmtMs(b.endFrame)}ms）${btn("end")}</div>
    ${pend ? "" : `<div class="row">帯ごと移動 ${btn("move")}</div>`}
    <div class="row"><span class="muted">長さ ${len}f（${QC.fmtMs(len)}ms）／${QC.charCount(b.text)}文字 ÷ ${(len / 30).toFixed(2)}秒＝${rate.toFixed(1)}文字/秒</span>
      ${rate > 14 ? `<span class="note">14文字/秒を超えています</span>` : ""}${len < QC.BAND_SHORT ? `<span class="note">1.4秒（42フレーム）未満です</span>` : ""}</div>
    <div class="muted">重なるカット：${under.map(x => `${esc(x.cut.id)}（${x.cut.tags.map(esc).join("・") || "タグなし"}）`).join("、")}／anchorCutId ${esc(b.anchorCutId)}</div>
    <textarea id="telopText" rows="2">${esc(b.text)}</textarea><div id="telopFit"></div>
    ${pend ? "" : `<div class="row" style="margin-top:12px"><button id="btnDelBand" class="danger">この帯を削除</button></div>`}`;
  d.querySelectorAll("button[data-b]").forEach(x => x.onclick = () => {
    const [mode, df] = x.dataset.b.split(","); pausePreview();
    const r = setBand(b.id, mode, (mode === "end" ? b.endFrame : b.startFrame) + +df);
    if (r.stopped) tip(r.stopped);
    finishBand(b.id);
  });
  const ta = $("telopText");
  showTelopFit(ta.value);
  ta.oninput = async () => {
    showTelopFit(ta.value); pausePreview();
    showTelopOverlay(ta.value);
    if (editingBand !== b.id) { editingBand = b.id; await preparePreview(); showTelopOverlay(ta.value); }
  };
  // フォーカスアウトで1手（第4.4章）
  ta.onchange = () => { editingBand = null; if (pend) confirmPending(ta.value); else setBandText(b.id, ta.value); };
  ta.onblur = () => {
    if (editingBand) { editingBand = null; preparePreview(); }
    if (S.pendingBand === pend && pend && !ta.value.trim()) confirmPending("");
  };
  if (pend) ta.focus();
  const del = $("btnDelBand"); if (del) del.onclick = () => deleteBand(b.id);
}

function renderDetail() {
  const d = $("detail"); const p = S.project;
  if (S.pendingBand || (S.selBand && bandOf(S.selBand))) return renderBandDetail(d);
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
  const fr = QC.displayFrames(c);
  const sp = spansNow().spans.get(c.id);
  const under = p.telopBands.filter(b => b.startFrame < sp.end && b.endFrame > sp.start).sort((a, b) => a.startFrame - b.startFrame);
  const scale = QC.totalScale(c.zoom.ratePerSec, fr);
  d.innerHTML = `<h3>${esc(c.id)} <span class="muted">${c.tags.map(esc).join("・")}</span></h3>
    ${linkBad(c.id) ? `<div class="note bad">${esc(linkMissing(c.id) ? S.links[c.id]?.missingWhat || "未リンク（受け渡しZIPを読み込んでください）" : S.links[c.id].paramReasons.join("／"))}</div>` : ""}
    <div class="row"><span>速度 ${c.speed}倍</span><span class="muted">（Claudeの指定値。変更できません）</span></div>
    <div class="row"><b>トリム</b> 表示 ${fr}f（${QC.fmtMs(fr)}ms）／セグメント ${c.segmentDurationFrames}f</div>
    <div class="row">in ${c.trimInFrame}f（${QC.fmtMs(c.trimInFrame)}ms）<button data-t="in,-1">−1f</button><button data-t="in,1">＋1f</button></div>
    <div class="row">out ${c.trimOutFrame}f（${QC.fmtMs(c.trimOutFrame)}ms）<button data-t="out,-1">−1f</button><button data-t="out,1">＋1f</button></div>
    <div class="row"><b>テロップ帯</b><span class="muted">タイムライン上 ${sp.start}〜${sp.end}f</span></div>
    ${under.length ? under.map(b => `<div class="row"><button data-band="${esc(b.id)}">${esc(b.id)}</button><span>${esc(b.text)}</span><span class="muted">${b.startFrame}〜${b.endFrame}f</span></div>`).join("") : `<div class="muted">このカットに重なる帯はありません（「帯を追加」で追加できます）</div>`}
    ${needsRender(c.id) ? `<div class="note">${renderNote(c.id)}</div>` : ""}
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
  d.querySelectorAll("button[data-band]").forEach(x => x.onclick = () => selectBand(x.dataset.band));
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
  if (!applyCutOp()) return;
  commit();
}

// ---------------- プレビュー（第4.3章：ダブルバッファ） ----------------
let centerMode = false;
let editingId = null; // まとめ画面の文面を入力中（入力中は segmentBase＋重ね表示）
let editingBand = null; // 文を入力中の帯。帯が重なるカットは、入力中 segmentBase＋重ね表示にする
function editingCuts() {
  const b = editingBand && (S.pendingBand?.id === editingBand ? S.pendingBand : bandOf(editingBand));
  return b ? QC.cutsUnder(S.project.cuts, b).map(x => x.cut.id) : [];
}
// Q25の回答：テロップ帯の重ね表示は、焼き込み前（入力中・未レンダリング）のカットを segmentBase で再生するときだけ行う
function bandTextAt(c, tSec) {
  const sp = spansNow().spans.get(c.id); if (!sp) return null;
  const f = sp.start + Math.floor(tSec * 30 + 1e-6);
  const b = [...S.project.telopBands, ...(S.pendingBand ? [S.pendingBand] : [])].find(x => f >= x.startFrame && f < x.endFrame);
  if (!b) return null;
  return editingBand === b.id && $("telopText") ? $("telopText").value : b.text;
}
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
  const p = S.project, list = [], ed = editingCuts();
  for (const c of p.cuts) list.push({ id: c.id, cut: c, inF: c.trimInFrame, outF: c.trimOutFrame, nr: needsRender(c.id), editing: ed.includes(c.id) || (centerMode && S.selected === c.id), path: null });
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
let play = { idx: 0, playing: false, front: "vA", gen: 0 }; // gen：再生の回。止めるたびに進め、前の回の再生処理を終わらせる
async function loadInto(vid, it) {
  const v = $(vid);
  if (!S.zip || linkMissing(it.id)) { v.removeAttribute("src"); v.load(); return false; }
  let u = await segUrl(it.path);
  if (!urlCache.has(it.path)) u = await segUrl(it.path); // 待っている間に解放された場合は作り直す
  if (v.dataset.path !== it.path || v.src !== u) { v.src = u; v.dataset.path = it.path; }
  await new Promise(r => { if (v.readyState >= 1) r(); else v.addEventListener("loadedmetadata", r, { once: true }); });
  const tgt = (it.seekF ?? it.inF) / 30 + 0.001;
  if (Math.abs(v.currentTime - tgt) >= 0.5 / 30) v.currentTime = tgt; // すでにその位置なら、シークし直さない（2026-12-09）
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
  // 帯を選んだときは、帯の開始フレームを表示する
  const sp = it.cut && S.seekTl != null ? spansNow().spans.get(it.id) : null;
  if (sp && S.seekTl >= sp.start && S.seekTl < sp.end) it.seekF = it.inF + S.seekTl - sp.start;
  keepUrls([it.path, list[idx + 1]?.path].filter(Boolean));
  $("previewMsg").textContent = !S.zip ? "セグメント未リンク" : linkMissing(it.id) ? `${it.id}：セグメントがありません` : (it.useBase ? "近似プレビュー（segmentBase＋重ね表示）" : it.path.startsWith("mem:") ? "再レンダリング済み" : "");
  const ok = await loadInto(play.front, it);
  $(play.front).classList.toggle("on", ok); $(other()).classList.remove("on");
  overlaysFor(it, ((it.seekF ?? it.inF) - it.inF) / 30);
  if (list[idx + 1]) await loadInto(other(), list[idx + 1]).catch(() => {});
  prefetchAudio(); // 音ありなら、再生に使う音声を前もってデコードしておく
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
    const txt = bandTextAt(c, tSec);
    if (txt) { ov.textContent = txt; ov.hidden = false; }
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
// ---------------- プレビューの再生（ダブルバッファ＋再生の時計＋Web Audio） ----------------
// 2026-12-09 追加報告（iPhone で、音ありだと境目ごとにしっかり止まる）と本人の回答「両方を一度に」による作り：
// ・音は Web Audio で鳴らす。各カットの音声を前もってデコードし、表示フレーム数どおりに切れ目なく並べて再生予約する。
//   video 要素は常に無音で、映像だけを受け持つ（iPhone では音ありの video 要素の再生開始に時間がかかり、境目で止まっていた）
// ・カットの切り替えは映像の進み具合を待たず「再生の時計」で決める。音ありは AudioContext の時刻、音なしは performance.now()。
//   映像の開始が遅れても、遅れは次のカットへ持ち越さない（総尺と音は時計どおりに進む）
// ・次のカットは境目の前に読み込み・位置合わせ・最初のフレームの準備まで済ませ、境目ではシークも読み込みもしない
const LEAD = 0.05; // 再生開始時の余裕（秒）。音と映像を同時に始めるため
const clk = { t0: 0, audio: false, srcs: [] };
const clockNow = () => clk.audio ? actx.currentTime - clk.t0 : performance.now() / 1000 - clk.t0;
let actx = null;
const audioBufs = new Map(); // セグメントのパス → Promise<AudioBuffer|null>
S.audioSched = []; // 検証用：予約した音（when・offset・duration は秒）
const soundOn = () => $("chkSound").checked;
function audioCtx() {
  if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) actx = new AC({ latencyHint: "playback" }); }
  return actx;
}
// タップの処理中に呼ぶ（iPhone は操作の中でないと音を出せない）
function wakeAudio() {
  const ctx = audioCtx(); if (!ctx) return;
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {} // マナースイッチがオンでも鳴らす（対応する iOS のみ）
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  const b = ctx.createBuffer(1, 1, ctx.sampleRate), src = ctx.createBufferSource(); src.buffer = b; src.connect(ctx.destination); src.start();
}
async function segBytes(path) { const m = path.match(/^mem:([^:]+):/); return m ? S.renders[m[1]]?.u8 : S.zip.read(path); }
function audioBuf(path) {
  if (!audioBufs.has(path)) audioBufs.set(path, (async () => {
    const ctx = audioCtx(); const u8 = await segBytes(path); if (!ctx || !u8) return null;
    const ab = u8.slice().buffer; // decodeAudioData は渡したバッファを使い切るため複製を渡す
    return new Promise((res) => { try { const pr = ctx.decodeAudioData(ab, res, () => res(null)); if (pr?.catch) pr.catch(() => res(null)); } catch { res(null); } });
  })());
  return audioBufs.get(path);
}
// 音ありのとき、再生する予定のカットの音声を前もってデコードしておく（使わなくなったものは捨てる）
function prefetchAudio() {
  if (!soundOn() || !S.project || !S.zip) return;
  const paths = playlist().filter(x => !linkMissing(x.id)).map(x => x.path);
  for (const k of [...audioBufs.keys()]) if (!paths.includes(k)) audioBufs.delete(k);
  for (const p of paths) audioBuf(p).catch(() => {});
}
function stopAudio() { for (const src of clk.srcs) { try { src.stop(); } catch {} } clk.srcs = []; }
// この回の再生（run）について、今の時計の位置から先の音を予約し、時計を AudioContext に切り替える
async function audioOn(run, fromStart = false) { // fromStart：再生の最初（位置0）から LEAD 秒後に始める
  const ctx = audioCtx(); if (!ctx) return false;
  if (ctx.state !== "running") { ctx.resume().catch(() => {}); await waitState(ctx, 500); }
  if (ctx.state !== "running") { // 時計が進まないまま待ち続けないよう、音なしで続ける
    if (run.gen === play.gen && play.playing) $("previewMsg").textContent = "音を出せませんでした（端末の制限）。音なしで再生します。▶ で止めて、もう一度 ▶ を押すと音ありで再生できることがあります";
    return false;
  }
  const bufs = await Promise.all(run.items.map(it => it.missing ? null : audioBuf(it.path)));
  if (run.gen !== play.gen || !play.playing || !soundOn()) return false;
  const pos = fromStart ? 0 : clockNow() + LEAD, t0 = ctx.currentTime + LEAD - pos;
  stopAudio(); S.audioSched = [];
  run.items.forEach((it, k) => {
    const s0 = run.st[k], s1 = run.st[k + 1];
    if (s1 <= pos || !bufs[k]) return;
    const off = Math.max(0, pos - s0), src = ctx.createBufferSource();
    src.buffer = bufs[k]; src.connect(ctx.destination);
    src.start(t0 + s0 + off, it.inF / 30 + off, s1 - s0 - off);
    clk.srcs.push(src); S.audioSched.push({ id: it.id, when: t0 + s0 + off, offset: it.inF / 30 + off, duration: s1 - s0 - off });
  });
  clk.t0 = t0; clk.audio = true;
  const bad = run.items.filter((it, k) => !it.missing && !bufs[k]).map(it => it.id);
  if (bad.length) $("previewMsg").textContent = `音声を準備できませんでした：${bad.join("、")}（この部分は無音になります）`;
  return true;
}
const waitState = (ctx, ms) => new Promise(r => { if (ctx.state === "running") return r(); const t = setTimeout(r, ms); ctx.addEventListener("statechange", function f() { if (ctx.state === "running") { clearTimeout(t); ctx.removeEventListener("statechange", f); r(); } }); });
function audioOff() { const pos = clockNow(); stopAudio(); clk.audio = false; clk.t0 = performance.now() / 1000 - pos; }

function pausePreview() {
  play.playing = false; play.gen++; play.run = null; $("btnPlay").textContent = "▶ 再生";
  for (const id of ["vA", "vB"]) $(id).pause();
  if (clk.audio) audioOff();
}
$("chkSound").onchange = (e) => {
  for (const id of ["vA", "vB"]) $(id).muted = true; // 映像の要素は常に無音（音は Web Audio）
  if (e.target.checked) { wakeAudio(); prefetchAudio(); if (play.playing && play.run) audioOn(play.run); }
  else if (clk.audio) audioOff();
};
// iPhone（Safari）は、タップの処理中に play() を呼ばれた video 要素にしか、以後の再生を許さないことがある（低電力モードでは無音でも）。
// プレビューは2つの video 要素を交互に使うため、タップの時点で両方に play() を呼んで許可を得ておく（2026-12-08 追加報告の修正）
function unlockPreviewVideos() {
  for (const id of ["vA", "vB"]) {
    const v = $(id), wasPaused = v.paused;
    const pr = v.play(); if (pr) pr.catch(() => {});
    if (wasPaused) v.pause();
  }
}
$("btnPlay").onclick = async () => {
  if (play.playing) return pausePreview();
  unlockPreviewVideos();
  if (soundOn()) wakeAudio();
  play.playing = true; const gen = ++play.gen; $("btnPlay").textContent = "❚❚ 停止";
  await preparePreview();
  if (play.gen === gen) runFrom(play.idx, gen);
};
const waitEv = (el, ev, ms) => new Promise(r => { const t = setTimeout(r, ms); el.addEventListener(ev, () => { clearTimeout(t); r(); }, { once: true }); });
// 境目の前に、次のカットを読み込み・位置合わせ・最初のフレームの準備まで済ませる（表示は今のカットの下に隠れたまま）
async function prerollInto(vid, it) {
  const ok = await loadInto(vid, it); const v = $(vid);
  if (!ok) { v.classList.remove("pre"); return false; }
  if (v.seeking) await waitEv(v, "seeked", 1500);
  if (v.readyState < 2) await waitEv(v, "loadeddata", 1500);
  v.classList.add("pre");
  return true;
}
// 時計が target（秒）に達するまで待つ。その間、毎フレーム onFrame を呼ぶ
function waitClock(target, live, onFrame) {
  return new Promise((res) => {
    const step = () => {
      if (!live()) return res(false);
      onFrame?.();
      const left = target - clockNow();
      if (left <= 0) return res(true);
      if (left > 0.05) setTimeout(step, Math.min(50, (left - 0.03) * 1000)); else requestAnimationFrame(step);
    };
    step();
  });
}
async function runFrom(idx, gen) {
  const live = () => play.playing && play.gen === gen; // 止めた後や、新しい再生が始まった後は、この回の処理を終える
  const list = playlist();
  const run = { gen, items: list.slice(idx).map(it => ({ ...it, missing: !S.zip || linkMissing(it.id) })), st: [0] };
  for (const it of run.items) run.st.push(run.st.at(-1) + (it.outF - it.inF) / 30);
  play.run = run;
  // 最初のカットを準備する
  const first = run.items[0];
  if (!first.missing) await prerollInto(play.front, first);
  if (soundOn() && audioCtx()) {
    $("previewMsg").textContent = "音声を準備しています…";
    await Promise.all(run.items.map(it => it.missing ? null : audioBuf(it.path)));
    $("previewMsg").textContent = "";
  }
  if (!live()) return;
  if (!(soundOn() && await audioOn(run, true))) { clk.audio = false; clk.t0 = performance.now() / 1000 + LEAD; }
  if (!live()) return;
  for (let k = 0; k < run.items.length && live(); k++) {
    const it = run.items[k], vid = play.front, v = $(vid), o = $(other());
    S.selected = it.id; renderTimeline();
    // 境目の時刻まで待ってから（最初のカットは LEAD 後）、このカットの映像を始める
    if (!(await waitClock(run.st[k] - 1 / 30, live))) break; // 1フレーム前に下で始めておき、境目で表に出す
    let pr = null;
    if (!it.missing) { pr = v.play().then(() => null, (e) => e); }
    if (!(await waitClock(run.st[k], live))) break;
    v.classList.toggle("on", !it.missing); v.classList.remove("pre");
    o.classList.remove("on"); o.pause();
    $("previewMsg").textContent = it.missing ? `${it.id}：セグメントがありません` : it.useBase ? "近似プレビュー（segmentBase＋重ね表示）" : "";
    overlaysFor(it, 0);
    // 次のカットの準備は、今のカットの映像が始まってから行う（境目で読み込みを重ねない）
    const playErr = pr ? await pr : null;
    if (playErr && live()) {
      pausePreview();
      $("previewMsg").textContent = `${it.id} を再生できませんでした（${playErr.name}）。▶ を押すと、このカットから続けて再生します`;
      return;
    }
    const next = run.items[k + 1];
    if (next) { keepUrls([it.path, next.path]); if (!next.missing) prerollInto(other(), next).catch(() => {}); }
    const ok = await waitClock(run.st[k + 1] - (next ? 1 / 30 : 0), live, () => {
      const t = v.currentTime;
      $("playPos").textContent = `${it.id} ${Math.floor(t * 30)}f`;
      if (it.useBase) overlaysFor(it, t - it.inF / 30);
    });
    if (!ok) break;
    if (next) play.front = other();
  }
  if (live()) {
    await waitClock(run.st.at(-1), live);
    if (live()) { pausePreview(); S.selected = list[0]?.id; renderEdit(); }
  }
}

// ---------------- プロジェクトJSONの書き出し（正本） ----------------
$("btnSaveJson").onclick = () => {
  const p = S.project; if (!p) return;
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  download(new Blob([serializeProject(p)], { type: "application/json" }), `${p.project.id}_v4_${ts}.json`);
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
  // v1.4：テロップ帯はセグメントのフレーム番号での区間として焼き込む（帯の移動・伸縮・トリムで変わる）
  return JSON.stringify({ bands: curIntervals(c), zoom: zoomOn ? c.zoom : null, trimIn: zoomOn ? c.trimInFrame : null });
}
S.renderKey = renderKey;
function needsRender(id) {
  if (id === "summary") return S.project.summaryScreen.needsRerender;
  const c = itemOf(id); return !!c && (!!c.needsRerender || (!!S.baseline && bandNeed(c)));
}
S.needsRender = needsRender;
const renderFresh = (id) => { const r = S.renders[id]; return r?.status === "ok" && r.key === renderKey(id); };
function renderFlag(id) {
  const r = S.renders[id], fresh = r && r.key === renderKey(id);
  if (fresh && r.status === "ok") return r.reasons.length ? `<span class="flag bad">再描画不一致</span>` : `<span class="flag ok">再描画済</span>`;
  if (fresh && r.status === "error") return `<span class="flag bad">再描画失敗</span>`;
  return `<span class="flag">再描画待ち</span>`;
}
function renderNote(id) {
  const r = S.renders[id], fresh = r && r.key === renderKey(id);
  const what = id === "summary" ? "文面を修正済みです。" : "テロップ帯の掛かり方、トリムまたはズームが受け渡し時と変わっています。";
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
      // 入力中の欄（帯の文など）は作り直さない（確定前の入力が消えるため）
      const typing = ["TEXTAREA", "INPUT"].includes(document.activeElement?.tagName) && $("detail").contains(document.activeElement);
      if (S.project) { renderTimeline(); if (S.selected === id && !typing) { renderDetail(); if (!play.playing) preparePreview(); } if (!$("screen-qc").hidden) renderQc(); }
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
      bytes = await eng.rerenderCut("rb_in.mp4", "rb_out.mp4", { bands: JSON.parse(key).bands, zoom: c.zoom, trimInFrame: c.trimInFrame });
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
  S.selBand = null; S.pendingBand = null; S.seekTl = f;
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
  for (const c of p.cuts) items.push({ id: c.id, path: c.segmentFinal.path, inF: c.trimInFrame, outF: c.trimOutFrame, segFrames: c.segmentDurationFrames, nr: needsRender(c.id) });
  items.push({ id: "summary", path: p.summaryScreen.segmentFinal.path, inF: 0, outF: p.summaryScreen.durationFrames, segFrames: p.summaryScreen.durationFrames, nr: p.summaryScreen.needsRerender });
  // needsRerender のものは、再レンダリング結果（segmentFinal 相当）を使う。未完了・古い場合はここで再レンダリングする
  // 変更16：帯が掛かり方を変えたカットだけを再レンダリングし、それ以外は segmentFinal をストリームコピーで使う
  exportLog.push(`再レンダリング対象：${items.filter(x => x.nr).map(x => x.id).join("、") || "なし"}／segmentFinal をそのまま使う：${items.filter(x => !x.nr).map(x => x.id).join("、") || "なし"}`,
    `テロップ帯：${p.telopBands.map(b => `${b.id} ${b.startFrame}〜${b.endFrame}f（${QC.cutsUnder(p.cuts, b).map(x => x.cut.id).join("・")}）`).join("、") || "なし"}`);
  S.lastExportPlan = items.map(x => ({ id: x.id, rerender: !!x.nr }));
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
    // ffmpeg.wasm の writeFile はバッファを worker へ移す（元の配列は空になる）。再レンダリング結果は次の書き出しとプレビューでも使うため、複製を渡す
    const u8 = it.mem ? it.mem.slice() : await S.zip.read(it.path);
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
async function refreshDrafts() {
  try { const gens = (await Store.listGenerations()).filter(g => g.confirmed); if (gens.length) renderDrafts(gens); } catch {}
}
function renderDrafts(gens) {
  $("draftCard").hidden = false;
  const shown = [...gens.filter(g => !g.pinned).slice(0, 5), ...gens.filter(g => g.pinned)];
  $("draftList").innerHTML = shown.map((g, i) => `<div class="gen"><span>${g.pinned ? "<b>残した下書き</b>　" : ""}${new Date(g.savedAt).toLocaleString("ja-JP")}<br><span class="muted">${esc(g.snapshot.project.project.title)}／カット ${g.cutCount}件／総尺 ${(g.totalFrames / 30).toFixed(2)}秒</span></span><button data-gen="${g.seq}">この世代で再開</button></div>`).join("");
  $("draftList").querySelectorAll("button[data-gen]").forEach(b => b.onclick = () => restoreGen(gens.find(g => g.seq === +b.dataset.gen)));
}
function restoreGen(g) {
  let p = g.snapshot.project, conv = [];
  if (p.schemaVersion !== 4) { // 旧版の下書きは、読み込みと同じ変換を通す
    const r = loadProjectJson(JSON.stringify(p));
    if (!r.ok) return showReport({ errors: r.errors, title: "下書き" });
    p = r.project; conv = r.conversions;
  }
  S.pending = p; S.pendingSource = `下書き（${new Date(g.savedAt).toLocaleString("ja-JP")}）`; S.conversions = conv;
  startProject(structuredClone(p), { unlinked: true });
  showReport({ title: S.pendingSource, unlinked: true, conversions: conv });
  show("edit");
  autoLinkStoredZip();
}
// 下書きの再開時：iPhone内に保存した受け渡しZIPがあれば、自動でリンクする（照合は毎回行う）
async function autoLinkStoredZip() {
  let rec = null;
  try { rec = await Store.loadZip(); } catch (e) { console.warn("保存したZIPを読めません", e); }
  if (!rec?.blob || !S.project || S.zip) return;
  try {
    const zip = await openZip(rec.blob);
    await linkDraftWithZip(zip, rec.name, rec.blob, true);
  } catch (e) {
    $("zipStatus").textContent = `iPhone内に保存した受け渡しZIPを開けませんでした（${e.message}）。受け渡しZIPを選んでください`;
  }
  if (!$("screen-edit").hidden) renderEdit();
}
boot();
