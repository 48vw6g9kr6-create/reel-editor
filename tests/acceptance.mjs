// 受け入れテスト（仕様書 第9章）のうち、PC（ヘッドレスChromium）で実施できるものの自動実行
// 注意：第9.1章のとおり、合格判定はiPhone実機でのみ行う。本スクリプトの結果は「PC参考」である。
// 実行：NODE_PATH=$(npm root -g) node tests/acceptance.mjs <fixtureDir> <outDir>
import { createRequire } from "module";
import fs from "fs";
import { execFileSync } from "child_process";
const { chromium } = createRequire(import.meta.url)("playwright");

const FX = process.argv[2], OUT = process.argv[3];
const URL0 = process.env.APP_URL || "http://localhost:8765/";
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const rec = (id, verdict, summary, evidence = {}) => { results.push({ id, verdict, summary, evidence }); console.log(`${id} ${verdict}：${summary}`); };

let browser = await chromium.launch();
async function fresh() {
  if (!browser.isConnected()) browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 402, height: 874 }, acceptDownloads: true });
  const pg = await ctx.newPage();
  const errors = [];
  pg.on("pageerror", e => errors.push(e.message));
  pg.on("console", m => { if (m.type() === "error") errors.push(m.text() + (m.location()?.url ? `（${m.location().url.slice(0, 60)}）` : "")); });
  // 動画の src 切り替えで起きる中断（ERR_ABORTED）は異常ではないため除く
  pg.on("requestfailed", r => { if (!/ERR_ABORTED/.test(r.failure()?.errorText ?? "")) errors.push(`requestfailed ${r.url().slice(0, 60)} ${r.failure()?.errorText}`); });
  await pg.goto(URL0);
  return { ctx, pg, errors };
}
async function loadZip(pg, name) {
  await pg.setInputFiles("#inZip", `${FX}/${name}.zip`);
  await pg.waitForFunction(() => /照合が終わりました|読み込めません/.test(document.querySelector("#zipStatus").textContent) || !document.querySelector("#reportCard").hidden && /止めました|拒否しました/.test(document.querySelector("#report").textContent), null, { timeout: 180000 });
  return { status: await pg.textContent("#zipStatus"), report: await pg.innerText("#report"), startVisible: await pg.isVisible("#btnStart") };
}
async function answer(pg, value, timeout = 3000) {
  try { await pg.waitForSelector("#dlg[open]", { timeout }); } catch { return false; }
  const body = await pg.innerText("#dlgBody");
  await pg.click(`#dlgBtns button[value="${value}"]`);
  return body;
}
async function exportNow(pg) {
  await pg.click('.tab[data-screen="qc"]');
  const blockers = await pg.innerText("#blockers");
  if (await pg.isDisabled("#btnExport")) return { blocked: true, blockers };
  await pg.click("#btnExport");
  await pg.waitForFunction(() => /書き出しました|失敗|キャンセル/.test(document.querySelector("#exportResult").textContent), null, { timeout: 600000 });
  const qc = await pg.evaluate(() => window.__app.qc && window.__app.qc.items.map(x => ({ id: x.id, checkId: x.checkId, status: x.status, hard: !!x.hard, detail: x.detail, jumpFrame: x.jumpFrame })));
  return { blocked: false, result: await pg.textContent("#exportResult"), qc, deliver: await pg.innerText("#deliverState"), deliverDisabled: await pg.isDisabled("#btnDeliver") };
}
// 再レンダリング（メモリ上）が全件終わるまで待つ
async function waitRenders(pg, timeout = 300000) {
  await pg.waitForFunction(() => {
    const S = window.__app; if (!S.project) return true;
    const ids = [...S.project.cuts.filter(c => S.needsRender(c.id)).map(c => c.id), ...(S.project.summaryScreen.needsRerender ? ["summary"] : [])];
    return ids.every(id => S.renders[id] && S.renders[id].status !== "running" && S.renders[id].key === S.renderKey(id));
  }, null, { timeout, polling: 500 });
  return pg.evaluate(() => Object.fromEntries(Object.entries(window.__app.renders).map(([k, r]) => [k, { status: r.status, reasons: r.reasons, ms: Math.round(r.ms || 0), error: r.error }])));
}
// 書き出しファイルの指定フレームを縮小して取り出し、2つの画像の指定領域の差分平均を求める（ネイティブffmpeg）
function frameRaw(file, frame, w = 270, h = 480) {
  return execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select='eq(n,${frame})',scale=${w}:${h},format=gray`, "-fps_mode", "passthrough", "-frames:v", "1", "-f", "rawvideo", "-"], { maxBuffer: 1 << 24 });
}
function regionDiff(a, b, w, y0, y1) { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = 0; x < w; x++) { s += Math.abs(a[y * w + x] - b[y * w + x]); n++; } return s / n; }
function savePng(file, frame, out) { execFileSync("ffmpeg", ["-v", "error", "-y", "-i", file, "-vf", `select='eq(n,${frame})',scale=540:960`, "-fps_mode", "passthrough", "-frames:v", "1", out]); }
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null; // 例：ONLY=T-02,T-12
const T = async (id, fn) => { if (ONLY && !ONLY.includes(id)) return; try { await fn(); } catch (e) { rec(id, "エラー", `テスト実行中の例外：${e.message}`); } };
const app = (pg, f, a) => pg.evaluate(f, a);
// テロップ帯（v1.4）の操作
async function editBand(pg, id, text) {
  await pg.click(`.band[data-id="${id}"]`); await pg.fill("#telopText", text); await pg.click("#detail h3"); await pg.waitForTimeout(200);
}
const bands = (pg) => app(pg, () => window.__app.project.telopBands.map(b => ({ ...b })));
const bandOf = async (pg, id) => (await bands(pg)).find(b => b.id === id);
const centerIn = (pg, sel) => pg.$eval(sel, e => e.scrollIntoView({ inline: "center", block: "nearest" }));
// 要素（帯の本体・端）を dx フレーム分だけドラッグする
async function dragFrames(pg, sel, dx) {
  await centerIn(pg, sel);
  const px = await app(pg, () => window.__app.PX);
  const bb = await (await pg.$(sel)).boundingBox();
  const x = bb.x + bb.width / 2, y = bb.y + bb.height / 2;
  await pg.mouse.move(x, y); await pg.mouse.down(); await pg.mouse.move(x + dx * px, y, { steps: 8 });
  const tipText = await pg.textContent("#tooltip"), tipShown = await pg.isVisible("#tooltip");
  await pg.mouse.up(); await pg.waitForTimeout(200);
  return tipShown ? tipText : "";
}
async function closeDialogs(pg) { while (await pg.isVisible("#dlg[open]")) { await pg.click("#dlgBtns button:last-child"); await pg.waitForTimeout(100); } }
const cutStart = (pg, id) => app(pg, (id) => { let a = 0; for (const c of window.__app.project.cuts) { if (c.id === id) return a; a += c.trimOutFrame - c.trimInFrame; } }, id);

// ---------- T-01 ----------
await T("T-01", async () => {
  const { ctx, pg, errors } = await fresh();
  const r = await loadZip(pg, "normal");
  const zipJson = JSON.parse(execFileSync("unzip", ["-p", `${FX}/normal.zip`, "project.json"]).toString());
  const st = await app(pg, () => ({ cuts: window.__app.project.cuts, summary: window.__app.project.summaryScreen, bands: window.__app.project.telopBands, sv: window.__app.project.schemaVersion }));
  const same = JSON.stringify(st.cuts) === JSON.stringify(zipJson.cuts) && JSON.stringify(st.summary) === JSON.stringify(zipJson.summaryScreen) && JSON.stringify(st.bands) === JSON.stringify(zipJson.telopBands);
  await pg.click("#btnStart");
  const clips = await pg.$$eval(".clip:not(.summary)", els => els.length);
  const laneBands = await pg.$$eval(".band", els => els.map(e => e.dataset.id));
  // 各カットを選んで、ズーム・速度と、重なるテロップ帯が表示されることを確認
  const shown = [];
  for (const c of zipJson.cuts) {
    await pg.click(`.clip[data-id="${c.id}"]`);
    const t = await pg.innerText("#detail");
    const over = zipJson.telopBands.filter(b => b.anchorCutId === c.id);
    shown.push(t.includes(`速度 ${c.speed}倍`) && t.includes("ズーム量") && (over.length ? over.every(b => t.includes(b.text)) : t.includes("重なる帯はありません")));
  }
  // 各帯を選んで、文が入力欄に出ることを確認
  const bandShown = [];
  for (const b of zipJson.telopBands) { await pg.click(`.band[data-id="${b.id}"]`); bandShown.push((await pg.inputValue("#telopText")) === b.text); }
  const ok = st.sv === 4 && r.report.includes("欠落・未知の項目はありません") && !/止めました/.test(r.report) && same && clips === zipJson.cuts.length && shown.every(Boolean) &&
    laneBands.join() === zipJson.telopBands.map(b => b.id).join() && bandShown.every(Boolean) && errors.length === 0;
  rec("T-01", ok ? "合格（PC参考）" : "不合格", `schemaVersion ${st.sv}。検証レポート「${r.report.split("\n")[1]}」。カット${clips}件、テロップ帯${laneBands.length}本（レーン表示）、JSONと読み込み後の状態の一致=${same}、全カットのズーム・速度・重なる帯の表示=${shown.every(Boolean)}、全帯の文の表示=${bandShown.every(Boolean)}`, { report: r.report, errors });
  await ctx.close();
});

// ---------- T-02 ----------
await T("T-02", async () => {
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart"); await pg.waitForTimeout(500);
  const order0 = await app(pg, () => window.__app.project.cuts.map(c => c.id));
  // 並べ替え（長押しドラッグ）：c02 を c03 の右側へ（c02 がタイムラインの左端に来るようにスクロールしてから）
  await pg.$eval('.clip[data-id="c02"]', e => { document.querySelector("#timeline").scrollLeft = e.offsetLeft; });
  const a = await pg.$('.clip[data-id="c02"]'), b = await pg.$('.clip[data-id="c03"]');
  const ba = await a.boundingBox(), bb = await b.boundingBox();
  await pg.mouse.move(ba.x + ba.width / 2, ba.y + 46); await pg.mouse.down(); await pg.waitForTimeout(700);
  await pg.mouse.move(bb.x + bb.width * 0.8, bb.y + 30, { steps: 8 }); await pg.mouse.up(); await pg.waitForTimeout(300);
  const order1 = await app(pg, () => window.__app.project.cuts.map(c => c.id));
  const bandsAfterReorder = await bands(pg);
  const c02s = await cutStart(pg, "c02");
  const reorderOk = order1.indexOf("c02") > order1.indexOf("c03") && bandsAfterReorder.find(x => x.id === "b02").startFrame === c02s; // 帯 b02 は c02 に追従
  // 削除
  await pg.click('.clip[data-id="c13"]'); await pg.click("#btnDelete");
  const delOk = !(await app(pg, () => window.__app.project.cuts.some(c => c.id === "c13")));
  // トリム（右端ハンドルのドラッグ と ±1f）
  await pg.click('.clip[data-id="c02"]');
  await (await pg.$('.clip[data-id="c02"]')).scrollIntoViewIfNeeded();
  const h = await (await pg.$('.clip[data-id="c02"] .h.r')).boundingBox();
  const px = await app(pg, () => window.__app.PX);
  await pg.mouse.move(h.x + 9, h.y + 40); await pg.mouse.down(); await pg.mouse.move(h.x + 9 - 10 * px, h.y + 40, { steps: 5 }); await pg.mouse.up();
  await pg.click('#detail button[data-t="in,1"]');
  const c02 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c02"));
  const trimOk = c02.trimOutFrame === 50 && c02.trimInFrame === 1;
  // テロップ文の修正（帯 b03 を選んで入力）
  await pg.click('.band[data-id="b03"]');
  await pg.fill("#telopText", "オリーブオイルでじっくり炒める");
  const overlay = await pg.innerText("#telopOverlay");
  await pg.click("#detail h3"); await pg.waitForTimeout(300);
  const b03 = await bandOf(pg, "b03");
  const c03nr = await app(pg, () => window.__app.needsRender("c03"));
  const telopOk = b03.text === "オリーブオイルでじっくり炒める" && c03nr && overlay === "オリーブオイルでじっくり炒める";
  // テロップ帯のドラッグ移動と端ドラッグ伸縮（b11：左隣の b10 との間に c11 の分の空きがある）
  const b11a = await bandOf(pg, "b11");
  await dragFrames(pg, '.band[data-id="b11"]', -10);
  const b11b = await bandOf(pg, "b11");
  await dragFrames(pg, '.band[data-id="b11"] .bh.r', 5);
  const b11c = await bandOf(pg, "b11");
  const bandDragOk = b11b.startFrame === b11a.startFrame - 10 && b11b.endFrame === b11a.endFrame - 10 && b11c.startFrame === b11b.startFrame && b11c.endFrame === b11b.endFrame + 5;
  // テロップ帯の追加と削除（c11 を選んで追加）
  await pg.click('.clip[data-id="c11"]');
  await pg.click("#btnAddBand"); await pg.fill("#telopText", "盛り付ける"); await pg.click("#detail h3"); await pg.waitForTimeout(200);
  const added = (await bands(pg)).find(x => x.text === "盛り付ける");
  const c11s = await cutStart(pg, "c11");
  if (added) { await pg.click(`.band[data-id="${added.id}"]`); await pg.click("#btnDelBand"); }
  const removed = !(await bands(pg)).some(x => x.text === "盛り付ける");
  const addDelOk = !!added && added.anchorCutId === "c11" && added.startFrame === c11s && added.endFrame === b11b.startFrame && removed;
  // ズーム調整（スライダーと中心タップ）
  await pg.click('.clip[data-id="c04"]');
  await pg.$eval("#zRate", el => { el.value = "0.03"; el.dispatchEvent(new Event("input")); el.dispatchEvent(new Event("change")); });
  await pg.click("#zCenter"); await pg.waitForTimeout(800);
  const pv = await (await pg.$("#preview")).boundingBox();
  await pg.mouse.click(pv.x + pv.width * 0.3, pv.y + pv.height * 0.6);
  const c04 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c04"));
  const transform = await pg.evaluate(() => [document.querySelector("#vA").style.transformOrigin, document.querySelector("#vB").style.transformOrigin].join("|"));
  const zoomOk = c04.zoom.ratePerSec === 0.03 && Math.abs(c04.zoom.centerX - 0.3) < 0.02 && Math.abs(c04.zoom.centerY - 0.6) < 0.02;
  const renders = await waitRenders(pg);
  const flags = await pg.$$eval('.clip[data-id="c03"] .flag, .clip[data-id="c04"] .flag', els => els.map(e => e.textContent));
  const ex = await exportNow(pg);
  // 焼き込みの確認：書き出しファイルの c03・c04 の中央フレームを、受け渡しZIPの segmentFinal の同じフレームと比べる
  const outPath = `${OUT}/T02_output.mp4`;
  let burn = {};
  if (!ex.blocked && /書き出しました/.test(ex.result)) {
    const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnShareOut")]); await dl.saveAs(outPath);
    const cuts = await app(pg, () => window.__app.project.cuts.map(c => ({ id: c.id, d: c.trimOutFrame - c.trimInFrame, inF: c.trimInFrame })));
    let acc = 0; const pos = {}; for (const c of cuts) { pos[c.id] = { start: acc, ...c }; acc += c.d; }
    const tmp = fs.mkdtempSync(`${OUT}/seg_`);
    for (const id of ["c03", "c04"]) execFileSync("unzip", ["-o", "-q", `${FX}/normal.zip`, `segments/${id}_final.mp4`, "-d", tmp]);
    const W = 270;
    const f3 = pos.c03.start + 40, f4 = pos.c04.start + pos.c04.d - 1;
    const o3 = frameRaw(outPath, f3), z3 = frameRaw(`${tmp}/segments/c03_final.mp4`, 40);
    const o4 = frameRaw(outPath, f4), z4 = frameRaw(`${tmp}/segments/c04_final.mp4`, pos.c04.inF + pos.c04.d - 1);
    const o4s = frameRaw(outPath, pos.c04.start), z4s = frameRaw(`${tmp}/segments/c04_final.mp4`, pos.c04.inF);
    // テロップ帯（y 300〜420）とそれ以外の差、ズームの起点（倍率1.0）と終点の差を比べる。再エンコードによる差（雑音）は両方に乗る
    burn = { telopBand: +regionDiff(o3, z3, W, 300, 420).toFixed(2), upperC03: +regionDiff(o3, z3, W, 0, 250).toFixed(2),
      zoomStart: +regionDiff(o4s, z4s, W, 0, 280).toFixed(2), zoomEnd: +regionDiff(o4, z4, W, 0, 280).toFixed(2) };
    savePng(outPath, f3, `${OUT}/T02_c03_telop.png`); savePng(outPath, f4, `${OUT}/T02_c04_zoom_end.png`);
  }
  const renderOk = ["c03", "c04"].every(id => renders[id]?.status === "ok" && !renders[id].reasons.length);
  const burnOk = burn.telopBand > burn.upperC03 + 1 && burn.zoomEnd > burn.zoomStart + 1;
  const all = reorderOk && delOk && trimOk && telopOk && bandDragOk && addDelOk && zoomOk && errors.length === 0 && renderOk && !ex.blocked && burnOk;
  rec("T-02", all ? "合格（PC参考）" : "不合格",
    `並べ替え=${reorderOk}（帯 b02 が c02 に追従）、削除=${delOk}、トリム=${trimOk}（out 60→${c02.trimOutFrame}、in 0→${c02.trimInFrame}）、テロップ文修正=${telopOk}（入力中はDOM重ね表示）、帯のドラッグ移動と端ドラッグ伸縮=${bandDragOk}（b11 ${b11a.startFrame}〜${b11a.endFrame}f → 移動 ${b11b.startFrame}〜${b11b.endFrame}f → 伸縮 ${b11c.startFrame}〜${b11c.endFrame}f）、帯の追加と削除=${addDelOk}（${added ? `${added.id} ${added.startFrame}〜${added.endFrame}f、anchor ${added.anchorCutId}` : "追加されず"}）、ズーム調整=${zoomOk}（${c04.zoom.ratePerSec}、中心 ${c04.zoom.centerX},${c04.zoom.centerY}）。確定後の再レンダリング：c03 ${renders.c03?.status}（${renders.c03?.ms}ms、照合1〜3 ${renders.c03?.reasons?.length ? "不一致" : "一致"}）、c04 ${renders.c04?.status}（${renders.c04?.ms}ms、照合1〜3 ${renders.c04?.reasons?.length ? "不一致" : "一致"}）、タイムライン表示「${flags.join("・")}」。書き出し=${ex.blocked ? "ブロック" : ex.result}。焼き込みの確認（書き出しとZIPのsegmentFinalの差分平均）：c03 テロップ帯 ${burn.telopBand}／テロップ外 ${burn.upperC03}、c04 上部 起点 ${burn.zoomStart}／終点 ${burn.zoomEnd}（画像は T02_c03_telop.png、T02_c04_zoom_end.png）。コンソールエラー${errors.length}件${errors.length ? `（${errors.join(" / ")}）` : ""}。素材は約52MBのダミー（61MB条件はiPhone実機で確認）`,
    { order0, order1, errors, renders, burn, bandsAfterReorder });
  await ctx.close();
});

// ---------- T-03 / T-04 / T-26（ダミー素材での参考） ----------
await T("T-03", async () => {
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnShareOut")]);
  const outPath = `${OUT}/T03_output.mp4`; await dl.saveAs(outPath);
  const [dl2] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveLog")]);
  const logPath = `${OUT}/T03_export_log.txt`; await dl2.saveAs(logPath);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", outPath]).toString());
  const v = probe.streams.find(s => s.codec_type === "video"), a = probe.streams.find(s => s.codec_type === "audio");
  const native = { width: v.width, height: v.height, codec: v.codec_name, profile: v.profile, level: v.level, pix_fmt: v.pix_fmt, r_frame_rate: v.r_frame_rate, avg_frame_rate: v.avg_frame_rate, nb_frames: v.nb_frames, acodec: a.codec_name, aprofile: a.profile, sample_rate: a.sample_rate, channels: a.channels, abitrate: a.bit_rate, format: probe.format.format_name };
  const profOk = native.width === 1080 && native.height === 1920 && native.codec === "h264" && native.profile === "High" && native.level === 42 && native.pix_fmt === "yuv420p" && native.r_frame_rate === "30/1" && native.avg_frame_rate === "30/1" && native.acodec === "aac" && native.aprofile === "LC" && native.sample_rate === "48000" && native.channels === 2 && native.format.includes("mp4");
  const appProf = ex.qc.find(x => x.id === "profile-mismatch");
  rec("T-03", profOk && appProf.status === "pass" ? "合格（PC参考）" : "不合格", `アプリの照合：${appProf.status}（${appProf.detail}）。ネイティブffprobeでの照合：${JSON.stringify(native)}`, { native, errors });
  fs.writeFileSync(`${OUT}/T03_qc.json`, JSON.stringify(ex, null, 1));
  const hard = ex.qc.filter(x => x.hard && x.status === "fail"), warn = ex.qc.filter(x => !x.hard && x.status === "warn"), pend = ex.qc.filter(x => x.status === "pending");
  rec("T-04", pend.length === 0 && hard.length === 0 && warn.length === 0 && !ex.deliverDisabled ? "合格（PC参考）" : "不合格",
    `検品リスト ${ex.qc.length}項目を表示。ハード失敗${hard.length}件、警告${warn.length}件${warn.length ? `（${warn.map(x => x.checkId).join("、")}）` : ""}、未実施${pend.length}件。納品完了：「${ex.deliver}」（ボタン${ex.deliverDisabled ? "無効" : "有効"}）`, { pending: pend, warn });
  const log = fs.readFileSync(logPath, "utf-8");
  const kbps = +log.match(/実測平均ビットレート：([\d.]+)kbps/)[1];
  const av = ex.qc.find(x => x.id === "av-sync-drift");
  const t26 = log.includes("-b:a 192k") && kbps >= 172.8 && kbps <= 211.2 && native.aprofile === "LC" && native.sample_rate === "48000" && native.channels === 2 && av.status === "pass";
  rec("T-26", t26 ? "参考実施（ダミー素材）" : "不合格", `書き出しログに「-b:a 192k」の記録あり=${log.includes("-b:a 192k")}、実測平均 ${kbps}kbps（基準172.8〜211.2）、AAC-LC 48kHz ステレオ、${av.detail}。実素材での実施は未実施`, {});
  await ctx.close();
});

// ---------- T-05 ----------
await T("T-05", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await app(pg, () => { const S = window.__app; });
  await pg.click('.clip[data-id="c05"]'); await pg.click("#btnDelete");
  await editBand(pg, "b02", "にんにくを丁寧に潰す");
  await app(pg, () => window.__flushSave());
  const snapOf = () => app(pg, () => ({ cuts: window.__app.project.cuts.map(c => c.id), bands: window.__app.project.telopBands.map(b => [b.id, b.text, b.startFrame, b.endFrame]) }));
  const before = await snapOf();
  await pg.reload();
  await pg.waitForSelector("#draftCard:not([hidden])", { timeout: 5000 });
  const crashDlg = await pg.isVisible("#dlg[open]");
  await pg.click("#draftList button[data-gen]");
  const after = await snapOf();
  const ok = JSON.stringify(before) === JSON.stringify(after);
  rec("T-05", ok ? "合格（PC参考）" : "不合格", `再読み込み後に下書き（最新の世代）から再開し、カット構成とテロップ帯が一致=${ok}（${after.cuts.length}カット、帯${after.bands.length}本。c05 削除で帯 b05 も削除）。正常終了扱いのため復旧ダイアログは出ない（表示=${crashDlg}）。再開後はセグメント未リンクで、受け渡しZIPの再読み込みを促す。PWA再起動はiPhoneで要確認`, { before, after });
  await ctx.close();
});

// ---------- T-07 / T-08 ----------
await T("T-07", async () => {
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "vfr");
  const warned = /CFRではないセグメント：segments\/c03_final\.mp4/.test(r.report);
  if (r.startVisible) await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const clipBad = await pg.$eval('.clip[data-id="c03"]', el => el.classList.contains("missing")).catch(() => null);
  rec("T-07", warned && ex.blocked && /c03/.test(ex.blockers) ? "合格（PC参考）" : "不合格", `警告表示=${warned}、書き出しブロック=${ex.blocked}（${ex.blockers.split("\n").find(l => l.includes("c03"))}）`, { report: r.report });
  await ctx.close();
});
await T("T-08", async () => {
  const out = [];
  for (const [v, id, re] of [["param", "c04", /crf=23\.0/], ["noaudio", "summary", /音声トラックがありません/]]) {
    const { ctx, pg } = await fresh();
    const r = await loadZip(pg, v);
    if (r.startVisible) await pg.click("#btnStart");
    const ex = await exportNow(pg);
    const line = ex.blockers.split("\n").find(l => l.includes(id === "summary" ? "まとめ画面" : id)) ?? "";
    out.push({ v, ok: ex.blocked && re.test(line), line, report: r.report });
    await ctx.close();
  }
  rec("T-08", out.every(x => x.ok) ? "合格（PC参考）" : "不合格", out.map(x => `${x.v}：ブロック=${x.ok}「${x.line}」`).join(" ／ "), out);
});

// ---------- T-09 / T-10 ----------
await T("T-09", async () => {
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "v999");
  const proj = await app(pg, () => window.__app.project);
  const ok = /読み込みを拒否しました/.test(r.report) && /schemaVersion 999/.test(r.report) && !r.startVisible && proj === null;
  rec("T-09", ok ? "合格（PC参考）" : "不合格", `拒否と理由表示=${ok}：「${r.report.split("\n").slice(1, 3).join(" ")}」。編集画面へ進むボタンは非表示、プロジェクトは開かれていない`, {});
  await ctx.close();
});
await T("T-10", async () => {
  const out = [];
  for (const v of ["unknownkey", "missingkey", "badtrim"]) {
    const { ctx, pg } = await fresh();
    const r = await loadZip(pg, v);
    const proj = await app(pg, () => window.__app.project);
    out.push({ v, stopped: /読み込みを止めました/.test(r.report) && !r.startVisible && proj === null, msg: r.report.split("\n").slice(2).join(" ") });
    await ctx.close();
  }
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "qcack");
  const acks = await app(pg, () => window.__app.project?.qcAcknowledgements);
  const qcOk = r.startVisible && acks?.length === 1;
  await ctx.close();
  rec("T-10", out.every(x => x.stopped) && qcOk ? "合格（PC参考）" : "不合格", out.map(x => `${x.v}：停止=${x.stopped}「${x.msg}」`).join(" ／ ") + ` ／ qcAcknowledgements付き：正常に読み込み=${qcOk}`, out);
});

// ---------- T-11 ----------
await T("T-11", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await pg.click('.clip[data-id="c01"]');
  for (let i = 0; i < 70; i++) await pg.click('#detail button[data-t="out,-1"]');
  const c01 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c01"));
  const tipText = await pg.textContent("#tooltip");
  // ドラッグでも9フレームで止まる
  await pg.click('.clip[data-id="c02"]');
  await (await pg.$('.clip[data-id="c02"]')).scrollIntoViewIfNeeded();
  const h = await (await pg.$('.clip[data-id="c02"] .h.l')).boundingBox();
  await pg.mouse.move(h.x + 9, h.y + 40); await pg.mouse.down(); await pg.mouse.move(h.x + 300, h.y + 40, { steps: 10 }); await pg.mouse.up();
  const c02 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c02"));
  // 全カット削除
  const n = await app(pg, () => window.__app.project.cuts.length);
  let zeroDlg = "";
  for (let i = 0; i < n + 3; i++) {
    while (await pg.isVisible("#dlg[open]")) { const d = await pg.innerText("#dlgBody"); if (d.includes("0件")) zeroDlg = d; await pg.click('#dlgBtns button:last-child'); await pg.waitForTimeout(100); }
    if (!(await app(pg, () => window.__app.project.cuts.length))) break;
    await pg.click("#btnDelete"); await pg.waitForTimeout(150);
  }
  while (await pg.isVisible("#dlg[open]")) { const d = await pg.innerText("#dlgBody"); if (d.includes("0件")) zeroDlg = d; await pg.click('#dlgBtns button:last-child'); await pg.waitForTimeout(100); }
  await pg.click('.tab[data-screen="qc"]');
  const left = await app(pg, () => window.__app.project.cuts.length);
  const disabled = await pg.isDisabled("#btnExport"), bl = await pg.innerText("#blockers");
  const ok = c01.trimOutFrame - c01.trimInFrame === 9 && c02.trimOutFrame - c02.trimInFrame === 9 && left === 0 && disabled && /0件/.test(bl) && /0件/.test(zeroDlg);
  rec("T-11", ok ? "合格（PC参考）" : "不合格", `−1fを70回押しても表示9フレームで停止（in ${c01.trimInFrame}／out ${c01.trimOutFrame}）、ツールチップ「${tipText}」。左端ドラッグも9フレームで停止（in ${c02.trimInFrame}／out ${c02.trimOutFrame}）。最後の1件の削除で確認ダイアログ表示、カット0件で書き出しボタン無効=${disabled}「${bl.trim()}」`, {});
  await ctx.close();
});

// ---------- T-12（強制終了）/ T-13 ----------
await T("T-12", async () => {
  const dir = fs.mkdtempSync(`${OUT}/profile_`);
  let ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 402, height: 874 } });
  let pg = ctx.pages()[0] ?? await ctx.newPage();
  await pg.goto(URL0);
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await editBand(pg, "b04", "唐辛子をひとつまみ加える");
  await pg.waitForTimeout(5500); // 自動保存（最大5秒間隔）を待つ
  const before = await app(pg, () => window.__app.project.telopBands.map(b => [b.id, b.text]));
  // 強制終了：ブラウザのプロセスをSIGKILLする（pagehideは発火しない）
  try { execFileSync("pkill", ["-9", "-f", "--", `--user-data-dir=${dir}`]); } catch {}
  await new Promise(r => setTimeout(r, 1500));
  ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 402, height: 874 } });
  pg = ctx.pages()[0] ?? await ctx.newPage();
  await pg.goto(URL0);
  const dlg = await pg.waitForSelector("#dlg[open]", { timeout: 5000 }).then(() => pg.innerText("#dlgBody")).catch(() => "");
  const shown = /前回の作業を復旧しますか/.test(dlg);
  if (shown) { await pg.click('#dlgBtns button.primary'); await pg.waitForFunction(() => window.__app.project, null, { timeout: 10000 }); }
  const after = await app(pg, () => window.__app.project?.telopBands.map(b => [b.id, b.text]));
  const ok = shown && JSON.stringify(before) === JSON.stringify(after);
  rec("T-12", ok ? "合格（PC参考）" : "不合格", `プロセス強制終了後の起動で復旧ダイアログを最初に表示=${shown}、直前の自動保存時点（テロップ修正済み）まで復旧=${JSON.stringify(before) === JSON.stringify(after)}。iPhoneのPWA強制終了は実機で要確認`, { dlg });
  await ctx.close();
});
await T("T-13", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await app(pg, () => window.__flushSave());
  let anomaly = "";
  for (let i = 0; i < 7; i++) await pg.click("#btnDelete"); // 5秒の間引きの間に7件削除（13→6）
  await pg.evaluate(() => { window.__flushSave(); });
  anomaly = (await answer(pg, "no", 5000)) || "";
  await pg.waitForTimeout(300);
  const gens = await pg.evaluate(async () => {
    const db = await new Promise(r => { const q = indexedDB.open("reel-editor", 1); q.onsuccess = () => r(q.result); });
    return await new Promise(r => { const q = db.transaction("generations").objectStore("generations").getAll(); q.onsuccess = () => r(q.result.map(g => ({ seq: g.seq, cutCount: g.cutCount, confirmed: g.confirmed }))); });
  });
  const latest = gens.filter(g => g.confirmed).sort((a, b) => b.seq - a.seq)[0];
  const ok = /13 → 6/.test(anomaly) && latest.cutCount === 13 && !gens.some(g => g.cutCount <= 6 && g.confirmed);
  rec("T-13", ok ? "合格（PC参考）" : "不合格", `カット数 13→6 の保存で確認ダイアログ「${anomaly.replace(/\s+/g, " ").slice(0, 60)}」を表示。「確定しない」を選ぶと、確定済みの最新世代はカット${latest.cutCount}件のまま（6件の世代は未確定）`, { gens });
  await ctx.close();
});

// ---------- T-14 / T-15 ----------
await T("T-14", async () => {
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "swap");
  const warned = /別ファイルの可能性：segments\/c05_final\.mp4/.test(r.report);
  const linked0 = await app(pg, () => !window.__app.links.c05.missing);
  await pg.click("#btnStart");
  const ex = await exportNow(pg);
  await pg.click('.tab[data-screen="select"]');
  await pg.click('#report button[data-fp="segments/c05_final.mp4"]');
  await answer(pg, "yes");
  await pg.waitForFunction(() => window.__app.links.c05 && !window.__app.links.c05.missing, null, { timeout: 120000 }).catch(() => {});
  const linked1 = await app(pg, () => !window.__app.links.c05.missing);
  const ok = warned && !linked0 && ex.blocked && linked1;
  rec("T-14", ok ? "合格（PC参考）" : "不合格", `指紋不一致の赤色警告=${warned}、自動リンクされない=${!linked0}（書き出しブロック=${ex.blocked}）、本人が明示確認した後にリンク=${linked1}`, { report: r.report });
  await ctx.close();
});
await T("T-15", async () => {
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "missing");
  await pg.click("#btnStart");
  const marked = await pg.$eval('.clip[data-id="c06"]', el => el.classList.contains("missing") && el.innerText.includes("欠落"));
  const ex = await exportNow(pg);
  rec("T-15", marked && ex.blocked ? "合格（PC参考）" : "不合格", `タイムライン上の欠落表示（赤枠・「欠落」）=${marked}、書き出しブロック=${ex.blocked}「${ex.blockers.split("\n")[1]}」`, {});
  await ctx.close();
});

// ---------- T-16 ----------
await T("T-16", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "blackhead"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const it = ex.qc.find(x => x.id === "head-black-frame");
  const others = ex.qc.filter(x => x.status === "fail" && x.id !== "head-black-frame").length + ex.qc.filter(x => x.status === "pending").length;
  rec("T-16", it.status === "fail" && ex.deliverDisabled ? "合格（PC参考）" : "不合格", `先頭黒フレームの判定は「${it.status}」：${it.detail}。納品完了ボタン${ex.deliverDisabled ? "無効" : "有効"}「${ex.deliver}」（黒フレーム以外のハード失敗・未実施 ${others}件）`, {});
  await ctx.close();
});

// ---------- T-17 ----------
await T("T-17", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "silence"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const sil = ex.qc.filter(x => x.id === "silence-range" && x.status === "warn");
  let jumped = null;
  if (sil.length) {
    await pg.click(`#qcList button[data-jump="${sil[0].jumpFrame}"]`);
    jumped = await app(pg, () => window.__app.selected);
  }
  const ok = sil.length >= 1 && /秒〜/.test(sil[0].detail) && jumped === "c07";
  rec("T-17", ok ? "合格（PC参考）" : "不合格", `${sil.map(x => `${x.checkId}「${x.detail}」`).join(" ／ ")}。ジャンプ後の選択カット=${jumped}（無音を入れたのは c07）`, { sil });
  await ctx.close();
});

// ---------- T-18（検品関数の単体確認） ----------
await T("T-18", async () => {
  const { ctx, pg } = await fresh();
  const out = await pg.evaluate(async () => {
    const QC = await import("./js/qc.js");
    const S = { project: { cuts: [], summaryScreen: { durationFrames: 90 }, project: { colorGrade: { brightnessPct: 20, contrastPct: 20, saturationPct: 20, appliedAt: "segment" } } }, links: {} };
    const ex = { info: { tracks: [], hasMoov: true, hasMdat: true }, bytes: 1, audioDecodedMs: 3000, silences: [], integratedLufs: -20.0 };
    return QC.buildQc(S, ex).find(x => x.id === "loudness");
  });
  rec("T-18", out.status === "warn" ? "合格（検品関数の単体確認。Q14の回答による試験方法）" : "不合格", `統合ラウドネス -20.0 を与えた場合：${out.status}「${out.detail}」。アプリの書き出しは常にloudnormで-16に合わせるため、試験は検品関数に値を与えて行う（Q14の回答）`, out);
  await ctx.close();
});

// ---------- T-19 ----------
await T("T-19", async () => {
  const dir = fs.mkdtempSync(`${OUT}/profile_`);
  let ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 402, height: 874 } });
  let pg = ctx.pages()[0] ?? await ctx.newPage();
  await pg.goto(URL0);
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await pg.click('.tab[data-screen="qc"]'); await pg.click("#btnExport");
  await pg.waitForFunction(() => /loudnorm/.test(document.querySelector("#progText").textContent), null, { timeout: 120000 });
  await ctx.close(); // 書き出しの途中で閉じる
  ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 402, height: 874 } });
  pg = ctx.pages()[0] ?? await ctx.newPage();
  await pg.goto(URL0);
  await answer(pg, "no", 1500);
  const outShown = await pg.isVisible("#outWrap");
  const qc = await app(pg, () => window.__app.qc);
  await pg.click("#draftList button[data-gen]").catch(() => {});
  await pg.click('.tab[data-screen="qc"]').catch(() => {});
  const res = await pg.textContent("#exportResult");
  rec("T-19", !outShown && qc === null && !res ? "合格（PC参考）" : "不合格", `書き出し中（loudnorm処理中）に閉じて再起動：成果物の表示=${outShown}、検品結果=${qc === null ? "なし" : "あり"}。書き出しファイルはメモリ上にのみ作り、完成するまで保存も表示もしない設計`, {});
  await ctx.close();
});

// ---------- T-20 / T-21 ----------
await T("T-20", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "longtelop"); await pg.click("#btnStart");
  const warnColor = await pg.$eval('.band[data-id="b02"]', el => el.classList.contains("warn") ? el.innerText : null);
  const ex = await exportNow(pg);
  const it = ex.qc.find(x => x.checkId === "telop-rate-b02");
  const ok = !!warnColor && it?.status === "warn" && /文字\/秒/.test(it.detail);
  rec("T-20", ok ? "合格（PC参考）" : "不合格", `帯 b02 の警告色=${!!warnColor}（${warnColor?.replace(/\s+/g, " ")}）、検品リスト：${it?.status}「${it?.detail}」`, {});
  await ctx.close();
});
await T("T-21", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "zoomedge"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const hit = ex.qc.find(x => x.checkId === "zoom-range-c08");
  const others = ex.qc.filter(x => x.id === "zoom-range" && x.status === "warn" && x.checkId !== "zoom-range-c08").map(x => x.checkId);
  rec("T-21", hit?.status === "warn" && /フレームアウト/.test(hit.detail) ? "合格（PC参考）" : "不合格", `中心 (0.00, 0.00) のカット c08：${hit?.status}「${hit?.detail}」。ほかのカットのズーム警告：${others.length ? others.join("、") : "なし"}`, {});
  await ctx.close();
});

// ---------- T-23 ----------
await T("T-23", async () => {
  const { ctx, pg } = await fresh();
  const r3 = await loadZip(pg, "v3");
  const conv3 = /schemaVersion 3 → 4/.test(r3.report);
  await pg.click("#btnStart");
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveJson")]);
  const saved = JSON.parse(fs.readFileSync(await dl.path(), "utf-8"));
  const name = dl.suggestedFilename();
  await ctx.close();
  const zip4 = JSON.parse(execFileSync("unzip", ["-p", `${FX}/normal.zip`, "project.json"]).toString());
  const bandsSame = JSON.stringify(saved.telopBands) === JSON.stringify(zip4.telopBands) && saved.cuts.every(c => !("telop" in c));
  const c2 = await fresh();
  const r2 = await loadZip(c2.pg, "v2");
  await c2.ctx.close();
  const conv = /schemaVersion 2 → 3/.test(r2.report) && /schemaVersion 3 → 4/.test(r2.report) && r2.startVisible;
  const b = await fresh();
  const r1 = await loadZip(b.pg, "v1");
  await b.ctx.close();
  const v1Rejected = /読み込みを拒否しました/.test(r1.report) && /schemaVersion 1/.test(r1.report) && !r1.startVisible;
  rec("T-23", conv3 && conv && saved.schemaVersion === 4 && bandsSame && v1Rejected ? "合格（PC参考。v1は拒否：Q10の回答）" : "不合格", `schemaVersion 3：変換内容の表示=${conv3}（「${r3.report.split("\n").find(l => l.includes("3 → 4"))}」）、保存は schemaVersion ${saved.schemaVersion}、帯 ${saved.telopBands.length}本が v4 の正常版と一致・カットの telop 項目なし=${bandsSame}、別名「${name}」で書き出し（元ファイルは変更しない）。schemaVersion 2：2→3 と 3→4 の両方の変換内容を表示して開ける=${conv}。schemaVersion 1：拒否=${v1Rejected}「${r1.report.split("\n").slice(2, 3).join("")}」`, {});
});

// ---------- T-27 ----------
await T("T-27", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "longtelop"); await pg.click("#btnStart");
  let ex = await exportNow(pg);
  await pg.fill('input[data-note="telop-rate-b02"]', "意図的に長い");
  await pg.click('#qcList button[data-ack="telop-rate-b02"]');
  const acked = await app(pg, () => window.__app.project.qcAcknowledgements.map(a => ({ ...a })));
  await pg.click('.tab[data-screen="edit"]');
  // 修正後も14文字/秒を超える文（表示2.0秒で29文字以上）にする
  await editBand(pg, "b02", "にんにくを包丁の腹でしっかり潰してから細かく刻んで香りを引き出していく");
  const afterEdit = await app(pg, () => window.__app.project.qcAcknowledgements.map(a => ({ ...a })));
  await waitRenders(pg);
  const ex2 = await exportNow(pg);
  const again = ex2.qc?.find(x => x.checkId === "telop-rate-b02");
  const againUnacked = again?.status === "warn" && await pg.$('#qcList button[data-ack="telop-rate-b02"]') !== null;
  await ctx.close();
  // 後半：silence-range の確認済みを、書き出しの再実行で失効させる
  const b = await fresh();
  await loadZip(b.pg, "silence"); await b.pg.click("#btnStart");
  const e1 = await exportNow(b.pg);
  const sil = e1.qc.find(x => x.id === "silence-range" && x.status === "warn");
  await b.pg.click(`#qcList button[data-ack="${sil.checkId}"]`);
  const e2 = await exportNow(b.pg);
  const acks2 = await b.pg.evaluate(() => window.__app.project.qcAcknowledgements);
  const unackedAgain = await b.pg.$(`#qcList button[data-ack="${sil.checkId}"]`) !== null;
  await b.ctx.close();
  const inv1 = afterEdit.find(a => a.checkId === "telop-rate-b02");
  const inv2 = acks2.find(a => a.checkId === sil.checkId);
  const part1 = !!inv1?.invalidatedAt && /テロップ文の修正/.test(inv1.invalidatedReason) && !ex2.blocked && againUnacked;
  const part2 = !!inv2?.invalidatedAt && /書き出しの再実行/.test(inv2.invalidatedReason) && unackedAgain;
  rec("T-27", part1 && part2 ? "合格（PC参考）" : "不合格",
    `帯 b02 の文の修正で telop-rate-b02 の記録が失効（invalidatedAt ${inv1?.invalidatedAt}、理由「${inv1?.invalidatedReason}」、記録は削除されず残る）。修正後の再書き出し=${ex2.blocked ? "ブロック" : "実行"}、telop-rate-b02 が再び未確認の警告として表示=${againUnacked}（${again?.detail}）。silence-range（${sil.checkId}）を確認済みにして書き出しを再実行→失効=${part2}、警告は再び未確認として表示=${unackedAgain}`, { acked, afterEdit, acks2 });
});

// ---------- 追加の確認：音声不足（apad）／速度1.5倍超 ----------
await T("追加-apad", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "shortaudio"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const av = ex.qc.find(x => x.id === "av-sync-drift"), du = ex.qc.find(x => x.id === "duration-mismatch");
  rec("追加-apad", av.status === "pass" ? "確認済み" : "不合格", `c09の音声を表示尺より6フレーム短くしたZIP：${av.detail}。${du.detail.split("。")[0]}`, {});
  await ctx.close();
});
await T("追加-speed", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "speedhigh"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const it = ex.qc.find(x => x.checkId === "speed-range-c05");
  rec("追加-speed", it?.status === "warn" ? "確認済み" : "不合格", `速度2.0倍のカット：${it?.status}「${it?.detail}」`, {});
  await ctx.close();
});

// ---------- 追加の確認（確認事項の回答 Q4〜Q15 の実装） ----------
await T("追加-静止", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "still"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const st = ex.qc.filter(x => x.id === "still-cut");
  const hit = st.find(x => x.checkId === "still-cut-c13");
  const ok = hit?.status === "warn" && st.filter(x => x.status === "warn").length === 1;
  rec("追加-静止", ok ? "確認済み" : "不合格", `c13（2.7秒、動きなし）：${hit?.status}「${hit?.detail}」。判定対象 ${st.length}件、警告 ${st.filter(x => x.status === "warn").length}件（Q6）`, { st });
  await ctx.close();
});
await T("追加-タグ", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "tagmismatch"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const tg = ex.qc.filter(x => x.id === "telop-tag-match");
  const hit = tg.find(x => x.checkId === "telop-tag-match-b03");
  const ok = hit?.status === "warn" && tg.filter(x => x.status === "warn").length === 1;
  rec("追加-タグ", ok ? "確認済み" : "不合格", `帯 b03（c03 に重なる）の文をタグを含まない文に変えたJSON：${hit?.status}「${hit?.detail}」。警告 ${tg.filter(x => x.status === "warn").length}件／判定 ${tg.length}件（Q8）`, {});
  await ctx.close();
});
await T("追加-尺", async () => {
  const { ctx, pg } = await fresh();
  const r = await loadZip(pg, "framemismatch");
  const proj = await app(pg, () => window.__app.project);
  const ok = /読み込みを止めました/.test(r.report) && /c01_final\.mp4 のフレーム数は 66/.test(r.report) && !r.startVisible && proj === null;
  rec("追加-尺", ok ? "確認済み" : "不合格", `segmentDurationFrames を70に書き換えたJSON（実ファイル66）：停止=${ok}「${r.report.split("\n").slice(2, 3).join("")}」（Q15）`, {});
  await ctx.close();
});
await T("追加-gainDb", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "gain"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const [dl] = ex.blocked ? [null] : await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveLog")]);
  const log = dl ? fs.readFileSync(await dl.path(), "utf-8") : "";
  const ok = !ex.blocked && /c01=3/.test(log) && /アプリでは適用しません/.test(log);
  rec("追加-gainDb", ok ? "確認済み" : "不合格", `c01 の gainDb=3：書き出し=${ex.blocked ? "ブロック" : "実行"}、書き出しログに記録のみ=${/アプリでは適用しません/.test(log)}（Q11）`, {});
  await ctx.close();
});
await T("追加-フェード", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await pg.click('.tab[data-screen="qc"]'); await pg.check("#chkFade");
  const saved = await app(pg, () => window.__app.project.project.audioJoin.boundaryCrossfade.enabled);
  const ex = await exportNow(pg);
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveLog")]);
  const log = fs.readFileSync(await dl.path(), "utf-8");
  const ok = saved === true && /境界フェード：有効/.test(log) && /afade=t=out/.test(log) && !ex.blocked;
  rec("追加-フェード", ok ? "確認済み" : "不合格", `検品画面のスイッチでオン→ project.audioJoin.boundaryCrossfade.enabled=${saved}、書き出しログ「境界フェード：有効」=${/境界フェード：有効/.test(log)}、afade 使用=${/afade=t=out/.test(log)}（Q12）`, {});
  await ctx.close();
});
await T("追加-即時保存", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await app(pg, () => window.__flushSave());
  await pg.waitForTimeout(300);
  await editBand(pg, "b02", "にんにくを軽く潰す");
  // 5秒の間引きを待たずに、画面を隠す通知だけで保存されるか
  await pg.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  await pg.waitForTimeout(800);
  const latest = await pg.evaluate(async () => {
    const db = await new Promise(r => { const q = indexedDB.open("reel-editor", 1); q.onsuccess = () => r(q.result); });
    const all = await new Promise(r => { const q = db.transaction("generations").objectStore("generations").getAll(); q.onsuccess = () => r(q.result); });
    const g = all.sort((a, b) => b.seq - a.seq)[0]; return g.snapshot.project.telopBands.find(b => b.id === "b02").text;
  });
  rec("追加-即時保存", latest === "にんにくを軽く潰す" ? "確認済み" : "不合格", `テロップ修正の直後（5秒の間引きの途中）に画面を隠す通知を送ると、最新の世代に修正が保存された=${latest === "にんにくを軽く潰す"}（Q13）`, {});
  await ctx.close();
});
await T("追加-再開", async () => {
  // テロップとまとめ画面を修正→プロジェクトJSONを保存→新しいページでZIP＋JSONを開く→needsRerender のものが再レンダリングされる
  const { ctx, pg } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await editBand(pg, "b05", "タコを入れて混ぜる");
  await pg.click(".clip.summary"); await pg.fill('input[data-line="2"]', "合計 380円（1人前）"); await pg.click("#detail h3");
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveJson")]);
  const jsonPath = `${OUT}/resume_project.json`; await dl.saveAs(jsonPath);
  await ctx.close();
  const saved = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
  const b = await fresh();
  await loadZip(b.pg, "normal");
  await b.pg.setInputFiles("#inJson", jsonPath);
  await b.pg.waitForFunction(() => window.__app.project?.cuts.find(c => c.id === "c05")?.needsRerender && window.__app.project.telopBands.find(x => x.id === "b05").text === "タコを入れて混ぜる", null, { timeout: 120000 });
  const renders = await waitRenders(b.pg);
  const report = await b.pg.innerText("#report");
  await b.pg.click("#btnStart");
  const ex = await exportNow(b.pg);
  await b.ctx.close();
  const ok = saved.cuts.find(c => c.id === "c05").needsRerender === true && saved.summaryScreen.needsRerender === true &&
    renders.c05?.status === "ok" && renders.summary?.status === "ok" && !renders.c05.reasons.length && !renders.summary.reasons.length && !ex.blocked && /書き出しました/.test(ex.result);
  rec("追加-再開", ok ? "確認済み" : "不合格", `保存したJSON：c05.needsRerender=${saved.cuts.find(c => c.id === "c05").needsRerender}、summaryScreen.needsRerender=${saved.summaryScreen.needsRerender}。ZIP＋JSONで再開→再レンダリング：c05 ${renders.c05?.status}（${renders.c05?.ms}ms）、まとめ画面 ${renders.summary?.status}（${renders.summary?.ms}ms）、照合1〜3一致。書き出し=${ex.result ?? "ブロック"}。検証レポート「${report.split("\n").find(l => l.includes("再レンダリング")) ?? ""}」`, { renders });
});

await T("追加-改行", async () => {
  // Q16：本人が入れた改行だけで改行し、はみ出る行は編集画面で注意を出す
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await pg.click('.band[data-id="b03"]');
  await pg.fill("#telopText", "オリーブオイルでじっくり炒める");
  await pg.waitForTimeout(300);
  const longNote = await pg.innerText("#telopFit");
  await pg.fill("#telopText", "オリーブオイルで\nじっくり炒める");
  await pg.waitForTimeout(300);
  const twoNote = await pg.innerText("#telopFit");
  await pg.click("#detail h3");
  const rate = await pg.innerText("#detail");
  await waitRenders(pg);
  const ex = await exportNow(pg);
  let png = null;
  if (!ex.blocked) {
    const outPath = `${OUT}/Q16_output.mp4`;
    const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnShareOut")]); await dl.saveAs(outPath);
    const start = await app(pg, () => { let a = 0; for (const c of window.__app.project.cuts) { if (c.id === "c03") return a; a += c.trimOutFrame - c.trimInFrame; } });
    png = `${OUT}/Q16_c03_two_lines.png`; savePng(outPath, start + 40, png);
  }
  const ok = /はみ出します：1行目（15文字/.test(longNote) && /入力したとおり/.test(twoNote) && /15文字 ÷/.test(rate) && !ex.blocked && errors.length === 0;
  rec("追加-改行", ok ? "確認済み" : "不合格", `1行15文字：「${longNote}」。改行入り（8文字＋7文字）：「${twoNote}」。文字数は改行を除いて数える（${rate.match(/\d+文字 ÷ [\d.]+秒＝[\d.]+文字\/秒/)?.[0]}）。再レンダリング後の書き出し=${ex.blocked ? "ブロック" : "実行"}（画像 Q16_c03_two_lines.png）（Q16）`, {});
  await ctx.close();
});
await T("追加-ズーム中心", async () => {
  // Q17：中心のずれ量が0.1以上のときだけ警告
  const { ctx, pg } = await fresh();
  const out = await pg.evaluate(async () => {
    const QC = await import("./js/qc.js");
    return [0.5, 0.42, 0.40, 0.372, 0.36, 0.3, 0.0].map(cx => ({ cx, ...QC.zoomCenterShift({ centerX: cx, centerY: 0.5 }, 1.06) }));
  });
  const ok = out.filter(x => x.shifted).map(x => x.cx).join(",") === "0.36,0.3,0";
  rec("追加-ズーム中心", ok ? "確認済み" : "不合格", `総倍率1.06でのずれ量と警告：${out.map(x => `中心X ${x.cx}→ずれ ${x.shift.toFixed(3)}${x.shifted ? "（警告）" : ""}`).join("、")}（Q17：0.1以上で警告）`, out);
  await ctx.close();
});

// ---------- T-28 / T-29（v1.4：テロップ帯。ダミー素材でのPC版） ----------
// 書き出しファイルの指定フレームのテロップ領域（下部）が、テロップのない segmentBase の同じフレームとどれだけ違うか
const tmpSegs = {};
function segFile(id, kind) {
  const key = `${id}_${kind}`;
  if (!tmpSegs[key]) { const d = fs.mkdtempSync(`${OUT}/seg_`); execFileSync("unzip", ["-o", "-q", `${FX}/normal.zip`, `segments/${key}.mp4`, "-d", d]); tmpSegs[key] = `${d}/segments/${key}.mp4`; }
  return tmpSegs[key];
}
// pos：{cutId: {start, inF}}。f：書き出しファイルのフレーム番号
function telopDiff(out, pos, cutId, f) {
  const o = frameRaw(out, f), z = frameRaw(segFile(cutId, "base"), pos[cutId].inF + f - pos[cutId].start);
  return { band: +regionDiff(o, z, 270, 300, 420).toFixed(2), upper: +regionDiff(o, z, 270, 0, 250).toFixed(2) };
}
// ズームのあるカットは画面全体が segmentBase と違うため、テロップ領域の差が上部の差より1.0以上大きいことで判定する
const hasTelop = (d) => d.band - d.upper > 1.0;
async function cutPos(pg) {
  const cuts = await app(pg, () => window.__app.project.cuts.map(c => ({ id: c.id, d: c.trimOutFrame - c.trimInFrame, inF: c.trimInFrame })));
  let a = 0; const pos = {}; for (const c of cuts) { pos[c.id] = { start: a, inF: c.inF, d: c.d }; a += c.d; } return pos;
}
async function exportAndSave(pg, name) {
  const ex = await exportNow(pg);
  if (ex.blocked || !/書き出しました/.test(ex.result)) return { ex, out: null, plan: null, log: "" };
  const out = `${OUT}/${name}.mp4`;
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnShareOut")]); await dl.saveAs(out);
  const [dl2] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveLog")]);
  const log = fs.readFileSync(await dl2.path(), "utf-8");
  const plan = await app(pg, () => window.__app.lastExportPlan);
  return { ex, out, plan, log };
}

await T("T-28", async () => {
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  // b05 を削除して c05 の上を空け、b04（c04：唐辛子を加える、57f）を c05 へまたがらせる
  await pg.click('.band[data-id="b05"]'); await pg.click("#btnDelBand");
  const b0 = await bandOf(pg, "b04");
  await dragFrames(pg, '.band[data-id="b04"]', 30);          // ドラッグで移動（c04→c05 にまたがる）
  const b1 = await bandOf(pg, "b04");
  await dragFrames(pg, '.band[data-id="b04"] .bh.r', 9);     // 右端のドラッグで伸ばす（66f＝2.2秒）
  const b2 = await bandOf(pg, "b04");
  const stopTip = await dragFrames(pg, '.band[data-id="b04"] .bh.r', 60); // b06 に重なる位置へ
  const b3 = await bandOf(pg, "b04");
  const b06 = await bandOf(pg, "b06");
  await pg.click("#btnUndo"); await pg.waitForTimeout(200);
  const b4 = await bandOf(pg, "b04");
  const dragOk = b1.startFrame === b0.startFrame + 30 && b1.endFrame === b0.endFrame + 30 && b2.startFrame === b1.startFrame && b2.endFrame === b1.endFrame + 9;
  const stopOk = b3.endFrame === b06.startFrame && /隣の帯 b06/.test(stopTip) && b4.endFrame === b2.endFrame;
  const need = await app(pg, () => window.__app.project.cuts.filter(c => window.__app.needsRender(c.id)).map(c => c.id));
  await waitRenders(pg);
  const { ex, out, plan, log } = await exportAndSave(pg, "T28_output");
  let frames = {}, frameOk = false;
  if (out) {
    const pos = await cutPos(pg);
    const s = b4.startFrame, e = b4.endFrame;
    frames = { before: telopDiff(out, pos, "c04", s - 1), first: telopDiff(out, pos, "c04", s), cross: telopDiff(out, pos, "c05", pos.c05.start), last: telopDiff(out, pos, "c05", e - 1), after: telopDiff(out, pos, "c05", e) };
    frameOk = !hasTelop(frames.before) && hasTelop(frames.first) && hasTelop(frames.cross) && hasTelop(frames.last) && !hasTelop(frames.after);
    savePng(out, s, `${OUT}/T28_b04_first.png`); savePng(out, e - 1, `${OUT}/T28_b04_last_on_c05.png`); savePng(out, e, `${OUT}/T28_after_b04.png`);
  }
  const rerendered = (plan || []).filter(x => x.rerender).map(x => x.id);
  const planOk = rerendered.join() === "c04,c05";
  const rate = ex.qc?.find(x => x.checkId === "telop-rate-b04"), tag = ex.qc?.find(x => x.checkId === "telop-tag-match-b04");
  const len = b4.endFrame - b4.startFrame;
  const rateOk = rate?.status === "pass" && rate.detail.includes(`${(len / 30).toFixed(2)}秒`);
  const tagOk = tag?.status === "warn" && /c05（タグ タコ・入れる）不一致/.test(tag.detail);
  const ok = dragOk && stopOk && planOk && frameOk && rateOk && tagOk && errors.length === 0;
  rec("T-28", ok ? "合格（PC参考。ダミー素材）" : "不合格",
    `b05 を削除し、b04 をドラッグで ${b0.startFrame}〜${b0.endFrame}f → ${b1.startFrame}〜${b1.endFrame}f（c04→c05 にまたがる）、右端ドラッグで ${b2.startFrame}〜${b2.endFrame}f（${len}f＝${(len / 30).toFixed(2)}秒）=${dragOk}。b06 に重なる位置へのドラッグは ${b3.endFrame}f で停止し、ツールチップ「${stopTip}」=${stopOk}（アンドゥで ${b4.endFrame}f に戻る）。` +
    `再レンダリング対象：${need.join("、")}、書き出しで再レンダリングしたカット：${rerendered.join("、")}（残りはsegmentFinalのストリームコピー）=${planOk}。` +
    `フレーム精度（書き出しとsegmentBaseのテロップ領域の差／上部の差）：開始の1つ前 ${frames.before?.band}/${frames.before?.upper}、開始 ${frames.first?.band}/${frames.first?.upper}、c05の先頭 ${frames.cross?.band}/${frames.cross?.upper}、終了の1つ前 ${frames.last?.band}/${frames.last?.upper}、終了 ${frames.after?.band}/${frames.after?.upper}=${frameOk}。` +
    `検品：${rate?.status}「${rate?.detail}」、${tag?.status}「${tag?.detail}」。実素材（0.6秒のカット）での実施はiPhone実機で必要`,
    { b0, b1, b2, b3, b4, need, plan, frames, log: log.split("\n").filter(l => /再レンダリング対象|テロップ帯：/.test(l)) });
  await ctx.close();
});

await T("T-29", async () => {
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  // 帯が1フレームも掛かっていない c11 を選んで追加
  await pg.click('.clip[data-id="c11"]');
  await pg.click("#btnAddBand");
  const pend = await app(pg, () => ({ ...window.__app.pendingBand }));
  await pg.fill("#telopText", "盛り付ける"); await pg.click("#detail h3"); await pg.waitForTimeout(200);
  const added = (await bands(pg)).find(b => b.text === "盛り付ける");
  const c11s = await cutStart(pg, "c11");
  const addOk = !!added && added.id === "b12" && added.anchorCutId === "c11" && added.startFrame === c11s && added.endFrame === c11s + 60;
  // 空文のまま確定：c13（帯なし）で追加して、何も入力せずにフォーカスを外す
  await pg.click('.clip[data-id="c13"]'); await pg.click("#btnAddBand"); await pg.click("#detail h3"); await pg.waitForTimeout(200);
  const emptyTip = await pg.textContent("#tooltip");
  const n1 = (await bands(pg)).length;
  const emptyOk = n1 === 12 && /文が空のため/.test(emptyTip);
  // 帯が重なっているカット（c03）では追加できない
  await pg.click('.clip[data-id="c03"]'); await pg.click("#btnAddBand");
  const fullTip = await pg.textContent("#tooltip");
  const fullOk = fullTip === "このカットには帯を追加できません。別のカットを選んでください" && !(await app(pg, () => window.__app.pendingBand));
  await waitRenders(pg);
  const e1 = await exportAndSave(pg, "T29_with_band");
  await pg.click('.tab[data-screen="edit"]');
  // 削除→再書き出し
  await pg.click('.band[data-id="b12"]'); await pg.click("#btnDelBand");
  const deleted = !(await bandOf(pg, "b12"));
  const e2 = await exportAndSave(pg, "T29_deleted");
  await pg.click('.tab[data-screen="edit"]');
  await pg.click("#btnUndo"); await pg.waitForTimeout(200);
  const restored = await bandOf(pg, "b12");
  let f = {}, frameOk = false;
  if (e1.out && e2.out) {
    const pos = await cutPos(pg);
    f = { add_first: telopDiff(e1.out, pos, "c11", c11s), add_last: telopDiff(e1.out, pos, "c11", c11s + 59), del_mid: telopDiff(e2.out, pos, "c11", c11s + 30) };
    frameOk = hasTelop(f.add_first) && hasTelop(f.add_last) && !hasTelop(f.del_mid);
    savePng(e1.out, c11s + 30, `${OUT}/T29_c11_with_band.png`); savePng(e2.out, c11s + 30, `${OUT}/T29_c11_deleted.png`);
  }
  const plan1 = (e1.plan || []).filter(x => x.rerender).map(x => x.id), plan2 = (e2.plan || []).filter(x => x.rerender).map(x => x.id);
  const ok = addOk && emptyOk && fullOk && deleted && !!restored && restored.text === "盛り付ける" && frameOk && plan1.join() === "c11" && plan2.join() === "c11" && errors.length === 0;
  rec("T-29", ok ? "合格（PC参考。ダミー素材）" : "不合格",
    `c11 を選んで「帯を追加」：仮の帯 ${pend.id} ${pend.startFrame}〜${pend.endFrame}f（初期長は min(66, 空き60)）→ 文を入力して確定=${addOk}。文が空のまま確定すると作られない=${emptyOk}（「${emptyTip}」）。帯が重なる c03 では「${fullTip}」=${fullOk}。` +
    `書き出し1（帯あり）：再レンダリング ${plan1.join("、") || "なし"}、c11 の先頭・末尾フレームにテロップ（差 ${f.add_first?.band}/${f.add_first?.upper}、${f.add_last?.band}/${f.add_last?.upper}）。削除して書き出し2：再レンダリング ${plan2.join("、") || "なし"}（変更19：削除した帯が重なっていたカットは、焼き込みの除去のため再レンダリング対象）、c11 にテロップなし（差 ${f.del_mid?.band}/${f.del_mid?.upper}）=${frameOk}。削除のアンドゥで復旧=${!!restored}`,
    { pend, added, restored, f, plan1, plan2, errors });
  await ctx.close();
});

// 2026-12-08 報告（継ぎ目ごとの時間伸び）：セグメントの音声が映像より長い場合でも、
// 映像は30fpsのフレームグリッド上に累積で並び（全間隔33.3ms＝CFR）、総尺は想定どおり、音声との差は33ms以内であること
function jointTiming(file) {
  const pts = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", file]).toString()
    .trim().split("\n").map(Number).sort((a, b) => a - b);
  const iv = pts.slice(1).map((t, i) => Math.round((t - pts[i]) * 1e4) / 10);
  const odd = iv.map((d, i) => [i + 1, d]).filter(([, d]) => Math.abs(d - 1000 / 30) > 1);
  const dur = (sel) => Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", sel, "-show_entries", "stream=duration", "-of", "csv=p=0", file]).toString().trim());
  return { frames: pts.length, intervals: iv.length, odd: odd.slice(0, 10), nOdd: odd.length, vDur: dur("v:0"), aDur: dur("a:0") };
}
await T("追加-継ぎ目", async () => {
  const res = {};
  for (const fx of ["normal", "longaudio"]) {
    const { ctx, pg, errors } = await fresh();
    await loadZip(pg, fx); await pg.click("#btnStart");
    const { ex, out } = await exportAndSave(pg, `joint_${fx}`);
    if (!out) { res[fx] = { blocked: true, ex }; await ctx.close(); continue; }
    const q = Object.fromEntries(ex.qc.filter(x => ["duration-mismatch", "av-sync-drift", "profile-mismatch"].includes(x.id)).map(x => [x.id, x.status]));
    const expSec = Number((ex.qc.find(x => x.id === "duration-mismatch").detail.match(/想定 ([\d.]+)秒/) || [])[1]);
    const t = jointTiming(out);
    const ok = t.nOdd === 0 && t.frames === Math.round(expSec * 30) && Math.abs(t.vDur - expSec) < 0.0005 && Math.abs((t.aDur - t.vDur) * 1000) <= 33 &&
      Object.values(q).every(s => s === "pass");
    res[fx] = { ok, expSec, ...t, qc: q, errors };
    await ctx.close();
  }
  const ok = Object.values(res).every(r => r.ok);
  rec("追加-継ぎ目", ok ? "合格（PC参考）" : "不合格", Object.entries(res).map(([k, r]) => r.blocked ? `${k}：書き出せず` :
    `${k}：映像${r.frames}フレーム／想定${Math.round(r.expSec * 30)}、映像尺${r.vDur.toFixed(3)}秒／想定${r.expSec.toFixed(3)}秒、音声${r.aDur.toFixed(3)}秒（差${((r.aDur - r.vDur) * 1000).toFixed(1)}ms）、33.3ms以外の間隔${r.nOdd}件${r.nOdd ? "（" + r.odd.map(([i, d]) => `#${i}:${d}ms`).join(" ") + "）" : ""}、アプリ検品 ${JSON.stringify(r.qc)}`).join("。"), res);
});
// 2026-12-06 報告（プレビューがカットの境目で都度止まる）：再生を押したら、最後まで境目で止まらずに進むこと。
// 各カットの表示時間（次のカットに切り替わるまで）が 表示フレーム数÷30 ＋0.3秒以内であること
await T("追加-プレビュー境目", async () => {
  const res = {};
  for (const fx of ["normal", "longaudio"]) {
    const { ctx, pg, errors } = await fresh();
    await loadZip(pg, fx); await pg.click("#btnStart");
    await waitRenders(pg);
    const exp = await app(pg, () => [...window.__app.project.cuts.map(c => ({ id: c.id, f: c.trimOutFrame - c.trimInFrame })), { id: "summary", f: window.__app.project.summaryScreen.durationFrames }]);
    const total = exp.reduce((a, x) => a + x.f, 0) / 30;
    await pg.evaluate(() => { window.__trace = []; let last = null; const t0 = performance.now();
      window.__traceTimer = setInterval(() => { const id = window.__app.selected; if (id !== last) { window.__trace.push({ id, t: (performance.now() - t0) / 1000 }); last = id; } }, 20); });
    await pg.click("#btnPlay");
    await pg.waitForFunction(() => /再生/.test(document.querySelector("#btnPlay").textContent), null, { timeout: (total * 2 + 20) * 1000 }).catch(() => {});
    const playingAtEnd = !/再生/.test(await pg.textContent("#btnPlay"));
    const tr = await pg.evaluate(() => { clearInterval(window.__traceTimer); const t = window.__trace; return t; });
    const t1 = await pg.evaluate(() => (performance.now()) / 1000);
    // 各カットの表示時間＝次のカットに切り替わった時刻との差（最後のカットは再生の終了まで）
    const seq = tr.filter((x, i) => i > 0 || x.id); // 先頭は再生前の選択（c01）
    const ids = seq.map(x => x.id);
    const dwell = seq.slice(0, -1).map((x, i) => ({ id: x.id, sec: Math.round((seq[i + 1].t - x.t) * 1000) / 1000, exp: (exp.find(e => e.id === x.id)?.f ?? 0) / 30 }));
    const late = dwell.filter(d => d.sec > d.exp + 0.3);
    const orderOk = JSON.stringify(ids.slice(0, exp.length)) === JSON.stringify(exp.map(e => e.id));
    res[fx] = { ok: !playingAtEnd && orderOk && !late.length, playingAtEnd, orderOk, ids, late, maxOver: Math.max(...dwell.map(d => d.sec - d.exp)), total, errors };
    await ctx.close();
  }
  const ok = Object.values(res).every(r => r.ok);
  rec("追加-プレビュー境目", ok ? "合格（PC参考）" : "不合格", Object.entries(res).map(([k, r]) =>
    `${k}：${r.playingAtEnd ? "最後まで進まず停止（" + r.ids.at(-1) + "で止まった）" : "最後まで再生"}、順序${r.orderOk ? "一致" : "不一致"}、` +
    `表示時間の超過 最大${r.maxOver.toFixed(3)}秒（基準0.3秒）${r.late.length ? "、超過：" + r.late.map(d => `${d.id} ${d.sec}秒/想定${d.exp.toFixed(3)}秒`).join(" ") : ""}`).join("。"), res);
});
// 2026-12-08 追加報告（iPhoneの編集画面で境目に止まる）：iPhone Safari の再生制限を模擬して確かめる。
// 模擬の内容（WebKitの方針を簡略化したもの。実機の挙動そのものではない）：音ありの video 要素は、
// ユーザー操作（タップ）から1秒以内に play() を呼ばれた要素だけが以後も再生でき、それ以外の play() は NotAllowedError で拒否される
const IOS_PLAY_POLICY = () => {
  let gestureAt = -1e9;
  addEventListener("click", () => { gestureAt = performance.now(); }, true);
  const orig = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!this.muted && !this.__unlocked) {
      if (performance.now() - gestureAt <= 1000) this.__unlocked = true;
      else { window.__rejected = (window.__rejected || 0) + 1; return Promise.reject(new DOMException("模擬：ユーザー操作なしの音あり再生", "NotAllowedError")); }
    }
    return orig.call(this);
  };
};
await T("追加-プレビュー境目-iOS模擬", async () => {
  const { ctx, pg, errors } = await fresh();
  await pg.addInitScript(IOS_PLAY_POLICY); await pg.reload();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await waitRenders(pg);
  await pg.check("#chkSound");
  const exp = await app(pg, () => [...window.__app.project.cuts.map(c => c.id), "summary"]);
  await pg.evaluate(() => { window.__trace = []; let last = null;
    window.__traceTimer = setInterval(() => { const id = window.__app.selected; if (id !== last) { window.__trace.push(id); last = id; } }, 20); });
  await pg.click("#btnPlay");
  await pg.waitForFunction(() => /再生/.test(document.querySelector("#btnPlay").textContent), null, { timeout: 90000 }).catch(() => {});
  const ids = await pg.evaluate(() => { clearInterval(window.__traceTimer); return window.__trace; });
  const st = await pg.evaluate(() => ({ playing: !/再生/.test(document.querySelector("#btnPlay").textContent), rejected: window.__rejected || 0, msg: document.querySelector("#previewMsg").textContent }));
  const reached = ids.includes("summary") && JSON.stringify(ids.slice(0, exp.length)) === JSON.stringify(exp);
  rec("追加-プレビュー境目-iOS模擬", reached && !st.playing ? "合格（PC参考・模擬）" : "不合格",
    `音あり・iPhoneの再生制限を模擬：${reached ? "最後まで順番どおりに再生" : `最後まで進まず（${ids.at(-1)}で${st.playing ? "止まったまま" : "停止"}）`}、拒否された play() ${st.rejected}回${st.msg ? "、表示「" + st.msg + "」" : ""}`, { ids, ...st, errors });
  await ctx.close();
});
// 2026-12-08 本人の報告「カットを選択すると再生できなくなる」と回答「止めて選択」：
// 再生中にカット（または帯）をタップすると再生が止まり、そのカットが選ばれる。続けて ▶ を押すと、そのカットから最後まで再生できる
await T("追加-再生中の選択", async () => {
  const res = {};
  for (const ios of [false, true]) {
    const { ctx, pg, errors } = await fresh();
    if (ios) { await pg.addInitScript(IOS_PLAY_POLICY); await pg.reload(); }
    await loadZip(pg, "normal"); await pg.click("#btnStart");
    await waitRenders(pg);
    if (ios) await pg.check("#chkSound");
    const st = () => pg.evaluate(() => ({ sel: window.__app.selected, playing: !/再生/.test(document.querySelector("#btnPlay").textContent),
      moving: ["vA", "vB"].some(id => !document.getElementById(id).paused) }));
    const steps = [];
    await pg.click("#btnPlay"); await pg.waitForTimeout(1500);
    await pg.click('.clip[data-id="c08"]'); await pg.waitForTimeout(800); const a = await st(); steps.push(a);
    const cutOk = a.sel === "c08" && !a.playing && !a.moving;
    await pg.evaluate(() => { window.__trace = []; let last = null; window.__traceTimer = setInterval(() => { const id = window.__app.selected; if (id !== last) { window.__trace.push(id); last = id; } }, 20); });
    await pg.click("#btnPlay");
    await pg.waitForFunction(() => /再生/.test(document.querySelector("#btnPlay").textContent), null, { timeout: 60000 }).catch(() => {});
    const ids = await pg.evaluate(() => { clearInterval(window.__traceTimer); return window.__trace; });
    const resumeOk = JSON.stringify(ids.slice(0, 7)) === JSON.stringify(["c08", "c09", "c10", "c11", "c12", "c13", "summary"]);
    await pg.click("#btnPlay"); await pg.waitForTimeout(1500);
    await pg.click('.band[data-id="b03"]'); await pg.waitForTimeout(800); const b = await st(); steps.push(b);
    const bandOk = !b.playing && !b.moving;
    await pg.click("#btnPlay"); await pg.waitForTimeout(2500); const c = await st(); steps.push(c);
    const againOk = c.playing && c.moving;
    res[ios ? "iOS模擬（音あり）" : "通常"] = { ok: cutOk && resumeOk && bandOk && againOk, cutOk, resumeOk, ids, bandOk, againOk, steps, errors };
    await ctx.close();
  }
  const ok = Object.values(res).every(r => r.ok);
  rec("追加-再生中の選択", ok ? "合格（PC参考）" : "不合格", Object.entries(res).map(([k, r]) =>
    `${k}：再生中に c08 をタップ→停止して c08 を選択=${r.cutOk}、▶ で c08 から最後まで再生=${r.resumeOk}（${r.ids.join("→")}）、再生中に帯 b03 をタップ→停止=${r.bandOk}、続けて ▶ で再生=${r.againOk}`).join("。"), res);
});
// 2026-12-09 追加報告（iPhone で、音ありだと境目ごとにしっかり止まる。音なしでも若干止まる）：
// 実機相当の条件として、video 要素の再生開始の遅れを模擬する（音ありの要素 400ms、無音の要素 100ms。数値は模擬のための仮定で、実機の実測ではない）。
// 音あり・音なしで通し再生し、次を確かめる：最後まで順番どおり／通しの所要時間が総尺＋0.3秒以内（遅れが境目ごとに積み重ならない）／
// 各カットの表示時間が 表示フレーム数÷30 ＋0.3秒以内（基準は変えない）／音ありでは、音が全カット分、継ぎ目なく予約されている／video 要素は常に無音
const PLAY_LATENCY = () => {
  const orig = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const ms = this.muted ? 100 : 400;
    return new Promise((res, rej) => setTimeout(() => orig.call(this).then(res, rej), ms));
  };
  window.__unmutedSeen = 0;
  setInterval(() => { for (const v of document.querySelectorAll("video")) if (!v.muted && !v.paused) window.__unmutedSeen++; }, 20);
};
await T("追加-プレビュー音と境目", async () => {
  const res = {};
  for (const sound of [true, false]) {
    const { ctx, pg, errors } = await fresh();
    await pg.addInitScript(PLAY_LATENCY); await pg.reload();
    await loadZip(pg, "normal"); await pg.click("#btnStart");
    await waitRenders(pg);
    if (sound) await pg.check("#chkSound");
    await pg.waitForTimeout(1500); // 音声の先読み（デコード）
    const exp = await app(pg, () => [...window.__app.project.cuts.map(c => ({ id: c.id, f: c.trimOutFrame - c.trimInFrame, inF: c.trimInFrame })), { id: "summary", f: window.__app.project.summaryScreen.durationFrames, inF: 0 }]);
    const total = exp.reduce((a, x) => a + x.f, 0) / 30;
    await pg.evaluate(() => { window.__trace = []; let last = null; const t0 = performance.now();
      window.__traceTimer = setInterval(() => { const id = window.__app.selected; if (id !== last) { window.__trace.push({ id, t: (performance.now() - t0) / 1000 }); last = id; } }, 10); });
    await pg.click("#btnPlay");
    await pg.waitForFunction(() => /再生/.test(document.querySelector("#btnPlay").textContent), null, { timeout: (total * 2 + 20) * 1000 }).catch(() => {});
    const r = await pg.evaluate(() => { clearInterval(window.__traceTimer); return { tr: window.__trace, end: null, sched: window.__app.audioSched || [], unmuted: window.__unmutedSeen, msg: document.querySelector("#previewMsg").textContent,
      playing: !/再生/.test(document.querySelector("#btnPlay").textContent) }; });
    const tr = r.tr; // 先頭は再生前から選ばれている c01（開始時刻は再生の準備を含むため、c01 の表示時間は判定に使わない）
    const ids = tr.map(x => x.id);
    const orderOk = JSON.stringify(ids.slice(0, exp.length)) === JSON.stringify(exp.map(e => e.id));
    const dwell = tr.slice(0, exp.length).map((x, i) => ({ id: x.id, sec: (tr[i + 1] ?? { t: NaN }).t - x.t, exp: exp[i].f / 30 }));
    const maxOver = Math.max(...dwell.slice(1, -1).map(d => d.sec - d.exp));
    // 通しの所要：c02 の開始から再生終了（先頭へ戻る）まで ＋ c01 の表示時間（想定）
    const runSec = (tr[exp.length]?.t ?? NaN) - tr[1].t + exp[0].f / 30;
    let schedOk = true, gapMax = 0;
    if (sound) {
      schedOk = r.sched.length === exp.length && r.sched.every((x, i) => x.id === exp[i].id && Math.abs(x.offset - exp[i].inF / 30) < 1e-6 && Math.abs(x.duration - exp[i].f / 30) < 1e-6);
      for (let i = 1; i < r.sched.length; i++) gapMax = Math.max(gapMax, Math.abs(r.sched[i].when - (r.sched[i - 1].when + r.sched[i - 1].duration)) * 1000);
      schedOk = schedOk && gapMax < 0.05;
    }
    const ok = !r.playing && orderOk && maxOver <= 0.3 && Math.abs(runSec - total) <= 0.3 && schedOk && r.unmuted === 0;
    res[sound ? "音あり" : "音なし"] = { ok, orderOk, maxOver, runSec, total, schedOk, gapMax, nSched: r.sched.length, sched: r.sched, exp, unmuted: r.unmuted, msg: r.msg, ids, errors };
    await ctx.close();
  }
  const ok = Object.values(res).every(r => r.ok);
  rec("追加-プレビュー音と境目", ok ? "合格（PC参考・遅れの模擬）" : "不合格", "再生開始の遅れを模擬（音ありの要素400ms、無音の要素100ms）。" + Object.entries(res).map(([k, r]) =>
    `${k}：順序${r.orderOk ? "一致" : "不一致"}、通しの所要 ${r.runSec.toFixed(3)}秒／総尺 ${r.total.toFixed(3)}秒（基準 ±0.3秒）、表示時間の超過 最大${r.maxOver.toFixed(3)}秒（基準0.3秒）` +
    (k === "音あり" ? `、音の予約 ${r.nSched}件・継ぎ目のすき間 最大${r.gapMax.toFixed(4)}ms（全カット分・継ぎ目なし=${r.schedOk}）` : "") + `、音ありの video 要素の再生 ${r.unmuted}回${r.msg ? "、表示「" + r.msg + "」" : ""}`).join("。"), res);
});
// 2026-12-11 報告（自動保存から再開すると素材のリンクが戻らず、ZIPを選び直しても欠落のまま）と、2026-12-26 本人の回答
// 「ZIPもiPhone内に保存」「下書きと違うZIPは、はっきり伝えて選ばせる」：
// ①リンクできたZIPは保存され、下書きの再開時に自動でリンクされる ②保存したZIPがない場合は未リンクで再開する
// ③下書きと別のZIPを選ぶと理由つきで選択肢が出る：「やめる」は未リンクのまま、「このZIPで新しく始める」はそのZIPで始め、元の下書きは「残した下書き」として残る
// ④保存したZIPが下書きと別の場合も、再開時に同じ選択肢が出て、元のZIPを選べばリンクできる
await T("追加-下書きとZIP", async () => {
  const { ctx, pg, errors } = await fresh();
  const st = () => app(pg, () => ({ zip: !!window.__app.zip, cuts: window.__app.project?.cuts.length, missing: Object.values(window.__app.links || {}).filter(v => v.missing).length,
    links: Object.keys(window.__app.links || {}).length, banner: !document.querySelector("#unlinkedBanner").hidden, status: document.querySelector("#zipStatus").textContent,
    saved: document.querySelector("#zipSaved").textContent, c01: window.__app.project?.cuts[0]?.segmentFinal.sizeBytes }));
  const waitLinked = () => pg.waitForFunction(() => /照合が終わりました|リンクしませんでした|開けませんでした|止め/.test(document.querySelector("#zipStatus").textContent) || document.querySelector("#dlg[open]"), null, { timeout: 180000 });
  const restore = async (pinned) => {
    await pg.reload(); await pg.waitForTimeout(1200);
    if (await pg.isVisible("#dlg[open]")) await pg.click('#dlgBtns button[value="no"]');
    const gens = await pg.$$("#draftList .gen");
    let target = gens[0];
    for (const g of gens) if (((await g.innerText()).includes("残した下書き")) === pinned) { target = g; break; }
    await (await target.$("button")).click();
  };
  const steps = {};
  // ① 保存したZIPで自動リンク
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  await pg.waitForFunction(() => /保存しました|保存できませんでした/.test(document.querySelector("#zipSaved").textContent), null, { timeout: 60000 });
  const savedMsg = await pg.textContent("#zipSaved");
  await pg.evaluate(() => window.__flushSave());
  const normalC01 = (await st()).c01;
  await restore(false); await waitLinked();
  steps.auto = await st();
  const okAuto = /保存しました/.test(savedMsg) && steps.auto.zip && steps.auto.missing === 0 && steps.auto.links === 14 && !steps.auto.banner;
  // ② 保存したZIPがない場合（iOS が保存領域を消した場合を模擬して、保存したZIPを消す）→ 未リンクで再開
  await pg.evaluate(() => new Promise(r => { const q = indexedDB.open("reel-editor", 2); q.onsuccess = () => { const t = q.result.transaction("zip", "readwrite"); t.objectStore("zip").delete("current"); t.oncomplete = () => { q.result.close(); r(); }; }; }));
  await restore(false); await pg.waitForTimeout(800);
  steps.noStore = await st();
  await pg.click('.tab[data-screen="select"]');
  // ③ 別のZIP（c01 を作り直した blackhead）を選ぶ → 選択肢。まず「やめる」
  await pg.setInputFiles("#inZip", `${FX}/blackhead.zip`);
  const dlg1 = await answer(pg, "no", 30000);
  await pg.waitForTimeout(500);
  steps.cancel = await st();
  const okCancel = steps.noStore.banner && !steps.noStore.zip && /別の受け渡しZIP/.test(dlg1 || "") && /大きさが違います/.test(dlg1 || "") && !steps.cancel.zip && steps.cancel.banner && /リンクしませんでした/.test(steps.cancel.status);
  // もう一度選んで「このZIPで新しく始める」
  await pg.setInputFiles("#inZip", `${FX}/blackhead.zip`);
  const dlg2 = await answer(pg, "new", 30000);
  await pg.waitForFunction(() => /照合が終わりました/.test(document.querySelector("#zipStatus").textContent), null, { timeout: 180000 });
  await pg.waitForTimeout(800);
  steps.fresh = await st();
  const draftsText = await pg.innerText("#draftList");
  const okNew = !!dlg2 && steps.fresh.zip && steps.fresh.missing === 0 && steps.fresh.c01 !== normalC01 && /残した下書き/.test(draftsText);
  await pg.waitForFunction(() => /保存しました/.test(document.querySelector("#zipSaved").textContent), null, { timeout: 60000 }).catch(() => {});
  await pg.evaluate(() => window.__flushSave());
  // ④ 残した下書き（normal から作ったもの）で再開 → 保存したZIPは blackhead → 選択肢 → やめる → normal を選ぶとリンク
  await restore(true);
  const dlg3 = await answer(pg, "no", 30000);
  await pg.waitForTimeout(500);
  steps.storeMismatch = await st();
  await pg.click('.tab[data-screen="select"]');
  await pg.setInputFiles("#inZip", `${FX}/normal.zip`);
  await waitLinked();
  const dlg4 = await pg.isVisible("#dlg[open]");
  steps.relink = await st();
  const okStore = /iPhone内に保存した受け渡しZIP/.test(dlg3 || "") && !steps.storeMismatch.zip && steps.storeMismatch.c01 === normalC01 && !dlg4 && steps.relink.zip && steps.relink.missing === 0;
  const ok = okAuto && okCancel && okNew && okStore;
  rec("追加-下書きとZIP", ok ? "合格（PC参考）" : "不合格",
    `①保存したZIPで再開時に自動リンク=${okAuto}（${steps.auto.links}件、欠落${steps.auto.missing}、警告帯${steps.auto.banner ? "あり" : "なし"}）。` +
    `②保存したZIPがない場合は未リンクで再開=${steps.noStore.banner && !steps.noStore.zip}。③別のZIP（blackhead）を選ぶと理由つきの選択肢が出て、「やめる」で未リンクのまま=${okCancel}、「このZIPで新しく始める」でそのZIPで始まり元の下書きが「残した下書き」として残る=${okNew}。` +
    `④残した下書きの再開時、保存したZIPが別物なら同じ選択肢が出て、元のZIPを選ぶとリンク=${okStore}。選択肢の文：「${(dlg1 || "").replace(/\s+/g, " ").slice(0, 160)}」`, { steps, dlg1, dlg3, errors });
  await ctx.close();
});
await T("追加-帯追従", async () => {
  // Q19・Q26：カットの並べ替え・トリム・削除で、帯は anchorCutId のカットに追従し、重なる分だけ前の帯を詰める。1フレーム未満になる操作は止める
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart");
  const A = (f, a) => pg.evaluate(async ([f, a]) => { const m = await import("./js/app.js"); return m[f](...a); }, [f, a]);
  // 並べ替え：c05 を先頭へ
  await A("reorder", ["c05", 0]);
  const r1 = await bands(pg);
  const reorderOk = r1.find(b => b.id === "b05").startFrame === 0 && r1.find(b => b.id === "b05").endFrame === 60 && r1.find(b => b.id === "b01").startFrame === 60 && r1.find(b => b.id === "b06").startFrame === 306;
  await pg.click("#btnUndo"); await pg.waitForTimeout(200);
  // トリム：c04 の out を 57→37（c05 以降が20フレーム前へ）。b04 は c04 に従って動かず、b05 と重なる20フレームを詰める
  await pg.click('.clip[data-id="c04"]');
  for (let i = 0; i < 20; i++) await pg.click('#detail button[data-t="out,-1"]');
  const r2 = await bands(pg);
  const notice = await pg.innerText("#bandNotice");
  const b04 = r2.find(b => b.id === "b04"), b05 = r2.find(b => b.id === "b05");
  const trimOk = b04.startFrame === 189 && b04.endFrame === 226 && b05.startFrame === 226 && b05.endFrame === 286 && /帯 b04：長さ \d+f → 37f/.test(notice);
  // 削除：c06 を削除すると b06 も削除される。アンドゥで戻る
  await pg.click('.clip[data-id="c06"]'); await pg.click("#btnDelete");
  const r3 = await bands(pg); const notice3 = await pg.innerText("#bandNotice");
  const delOk = !r3.some(b => b.id === "b06") && /帯 b06「トマトを潰す」：対応するカット c06 が削除された/.test(notice3);
  await pg.click("#btnUndo"); await pg.waitForTimeout(200);
  const undoOk = (await bands(pg)).some(b => b.id === "b06");
  const acks = await app(pg, () => window.__app.project.qcAcknowledgements.length);
  await ctx.close();
  // 止める場合：c01 を anchor に持ち、c13 の上（740〜760f）に置いた帯があるJSONで c13 を削除すると、帯が範囲外（1フレーム未満）になる
  const zj = JSON.parse(execFileSync("unzip", ["-p", `${FX}/normal.zip`, "project.json"]).toString());
  zj.telopBands.push({ id: "b12", text: "範囲外テスト", startFrame: 740, endFrame: 760, position: "bottom", align: "left", anchorCutId: "c01" });
  const jp = `${OUT}/band_beyond.json`; fs.writeFileSync(jp, JSON.stringify(zj));
  const b = await fresh();
  await loadZip(b.pg, "normal"); await b.pg.setInputFiles("#inJson", jp); await b.pg.waitForTimeout(1500);
  await b.pg.click("#btnStart");
  await b.pg.click('.clip[data-id="c13"]'); await b.pg.click("#btnDelete");
  const dlg = await answer(b.pg, "OK", 3000);
  const kept = await b.pg.evaluate(() => window.__app.project.cuts.some(c => c.id === "c13") && window.__app.project.telopBands.some(x => x.id === "b12"));
  await b.ctx.close();
  const stopOk = /帯 b12「範囲外テスト」が1フレーム未満になります/.test(dlg || "") && kept;
  const ok = reorderOk && trimOk && delOk && undoOk && stopOk && errors.length === 0;
  rec("追加-帯追従", ok ? "確認済み" : "不合格",
    `並べ替え（c05を先頭へ）で b05 が 0〜60f、b01 が 60f〜へ平行移動=${reorderOk}。c04 の out を20フレーム詰めると、b04 は動かず b05 が20フレーム前へ、重なる分 b04 を 57f→37f に詰めて表示（1フレームずつ操作したため、表示は最後の1手の分）=${trimOk}（「${notice.replace(/\s+/g, " ").slice(0, 120)}」）。c06 の削除で b06 も削除=${delOk}、アンドゥで復旧=${undoOk}。帯が1フレーム未満になる削除は止める=${stopOk}（「${(dlg || "").replace(/\s+/g, " ")}」）（Q19・Q26）`,
    { r1, r2, r3 });
});

for (const id of ["T-06", "T-22", "T-24", "T-25"]) {
  if (ONLY && !ONLY.includes(id)) continue;
  rec(id, "未実施（iPhone実機・実素材が必要）", {
    "T-06": "回転メタデータ付きMOV由来のセグメントが必要（実素材）。アプリ側の読み込み時の向きの照合（tkhd行列）は実装済み",
    "T-22": "iPhone実機で30分連続編集が必要。メモリ逼迫の代替（書き出し開始前と画面を隠すときの即時保存：Q13の回答）は実装済みで、PCでの確認は「追加-即時保存」",
    "T-24": "実素材の受け渡しZIPが必要（loudnormのdynamic切り替えの確認）",
    "T-25": "実素材の書き出しを本人が耳で確認する。境界フェードは検品画面のスイッチで有効化できる（Q12の回答。PCでの確認は「追加-フェード」）",
  }[id]);
}

fs.writeFileSync(`${OUT}/acceptance_results.json`, JSON.stringify({ at: new Date().toISOString(), url: URL0, env: "Chromium（Playwright、ヘッドレス）", results }, null, 1));
await browser.close();
