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
  pg.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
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
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null; // 例：ONLY=T-02,T-12
const T = async (id, fn) => { if (ONLY && !ONLY.includes(id)) return; try { await fn(); } catch (e) { rec(id, "エラー", `テスト実行中の例外：${e.message}`); } };
const app = (pg, f) => pg.evaluate(f);

// ---------- T-01 ----------
await T("T-01", async () => {
  const { ctx, pg, errors } = await fresh();
  const r = await loadZip(pg, "normal");
  const zipJson = JSON.parse(execFileSync("unzip", ["-p", `${FX}/normal.zip`, "project.json"]).toString());
  const st = await app(pg, () => ({ cuts: window.__app.project.cuts, summary: window.__app.project.summaryScreen, sv: window.__app.project.schemaVersion }));
  const same = JSON.stringify(st.cuts) === JSON.stringify(zipJson.cuts) && JSON.stringify(st.summary) === JSON.stringify(zipJson.summaryScreen);
  await pg.click("#btnStart");
  const clips = await pg.$$eval(".clip:not(.summary)", els => els.length);
  // 各カットを選んで、テロップ・ズーム・速度が表示されることを確認
  const shown = [];
  for (const c of zipJson.cuts) {
    await pg.click(`.clip[data-id="${c.id}"]`);
    const t = await pg.innerText("#detail");
    shown.push(t.includes(`速度 ${c.speed}倍`) && t.includes("ズーム量") && (c.telop ? (await pg.inputValue("#telopText")) === c.telop.text : t.includes("テロップなし")));
  }
  const ok = r.report.includes("欠落・未知の項目はありません") && !/止めました/.test(r.report) && same && clips === zipJson.cuts.length && shown.every(Boolean);
  rec("T-01", ok ? "合格（PC参考）" : "不合格", `検証レポート「${r.report.split("\n")[1]}」。カット${clips}件、JSONと読み込み後の状態の一致=${same}、全カットのテロップ・ズーム・速度の表示=${shown.every(Boolean)}`, { report: r.report, errors });
  await ctx.close();
});

// ---------- T-02 ----------
await T("T-02", async () => {
  const { ctx, pg, errors } = await fresh();
  await loadZip(pg, "normal"); await pg.click("#btnStart"); await pg.waitForTimeout(500);
  const order0 = await app(pg, () => window.__app.project.cuts.map(c => c.id));
  // 並べ替え（長押しドラッグ）：c01 を c03 の右側へ
  await (await pg.$('.clip[data-id="c01"]')).scrollIntoViewIfNeeded();
  const a = await pg.$('.clip[data-id="c01"]'), b = await pg.$('.clip[data-id="c03"]');
  const ba = await a.boundingBox(), bb = await b.boundingBox();
  await pg.mouse.move(ba.x + ba.width / 2, ba.y + 46); await pg.mouse.down(); await pg.waitForTimeout(700);
  await pg.mouse.move(bb.x + bb.width * 0.8, bb.y + 30, { steps: 8 }); await pg.mouse.up(); await pg.waitForTimeout(300);
  const order1 = await app(pg, () => window.__app.project.cuts.map(c => c.id));
  const reorderOk = order1.indexOf("c01") > order1.indexOf("c03");
  // 削除
  await pg.click('.clip[data-id="c13"]'); await pg.click("#btnDelete");
  const delOk = !(await app(pg, () => window.__app.project.cuts.some(c => c.id === "c13")));
  // トリム（右端ハンドルのドラッグ と ±1f）
  await pg.click('.clip[data-id="c02"]');
  await (await pg.$('.clip[data-id="c02"]')).scrollIntoViewIfNeeded();
  const h = await (await pg.$('.clip[data-id="c02"] .h.r')).boundingBox();
  await pg.mouse.move(h.x + 9, h.y + 40); await pg.mouse.down(); await pg.mouse.move(h.x + 9 - 16, h.y + 40, { steps: 5 }); await pg.mouse.up();
  await pg.click('#detail button[data-t="in,1"]');
  const c02 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c02"));
  const trimOk = c02.trimOutFrame === 50 && c02.trimInFrame === 1;
  // テロップ修正
  await pg.click('.clip[data-id="c03"]');
  await pg.fill("#telopText", "オリーブオイルでじっくり炒める");
  const overlay = await pg.innerText("#telopOverlay");
  await pg.click("#detail h3"); await pg.waitForTimeout(300);
  const c03 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c03"));
  const telopOk = c03.telop.text === "オリーブオイルでじっくり炒める" && c03.needsRerender === true && overlay === "オリーブオイルでじっくり炒める";
  // ズーム調整（スライダーと中心タップ）
  await pg.click('.clip[data-id="c04"]');
  await pg.$eval("#zRate", el => { el.value = "0.03"; el.dispatchEvent(new Event("input")); el.dispatchEvent(new Event("change")); });
  await pg.click("#zCenter"); await pg.waitForTimeout(800);
  const pv = await (await pg.$("#preview")).boundingBox();
  await pg.mouse.click(pv.x + pv.width * 0.3, pv.y + pv.height * 0.6);
  const c04 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c04"));
  const transform = await pg.evaluate(() => [document.querySelector("#vA").style.transformOrigin, document.querySelector("#vB").style.transformOrigin].join("|"));
  const zoomOk = c04.zoom.ratePerSec === 0.03 && Math.abs(c04.zoom.centerX - 0.3) < 0.02 && Math.abs(c04.zoom.centerY - 0.6) < 0.02;
  const ex = await exportNow(pg);
  const all = reorderOk && delOk && trimOk && telopOk && zoomOk && errors.length === 0;
  rec("T-02", all ? "一部実施（焼き込み未実装）" : "不合格",
    `並べ替え=${reorderOk}、削除=${delOk}、トリム=${trimOk}（out 60→${c02.trimOutFrame}、in 0→${c02.trimInFrame}）、テロップ修正=${telopOk}（DOM重ね表示に反映）、ズーム調整=${zoomOk}（${c04.zoom.ratePerSec}、中心 ${c04.zoom.centerX},${c04.zoom.centerY}、CSS transform-origin ${transform}）。コンソールエラー${errors.length}件${errors.length ? `（${errors.join(" / ")}）` : ""}。テロップとズームの焼き込み（再レンダリング）は仕様確認待ちで未実装のため、変更後は書き出しがブロックされる（${ex.blocked ? "ブロックを確認" : "ブロックされない"}）。素材は約52MBのダミー（61MB条件はiPhone実機で確認）`,
    { order0, order1, errors, blockers: ex.blockers });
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
  rec("T-04", pend.length === 0 && hard.length === 0 && warn.length === 0 && !ex.deliverDisabled ? "合格（PC参考）" : "未達（仕様確認待ち）",
    `検品リストは表示された。ハード失敗${hard.length}件、警告${warn.length}件、未実施${pend.length}件（${pend.map(x => x.checkId).join("、")}）。未実施の検品が残るため納品完了ボタンは押せない：「${ex.deliver}」`, { pending: pend });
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
  await pg.click('.clip[data-id="c02"]'); await pg.fill("#telopText", "にんにくを丁寧に潰す"); await pg.click("#detail h3");
  await app(pg, () => window.__flushSave());
  const before = await app(pg, () => window.__app.project.cuts.map(c => [c.id, c.telop?.text ?? null]));
  await pg.reload();
  await pg.waitForSelector("#draftCard:not([hidden])", { timeout: 5000 });
  const crashDlg = await pg.isVisible("#dlg[open]");
  await pg.click("#draftList button[data-gen]");
  const after = await app(pg, () => window.__app.project.cuts.map(c => [c.id, c.telop?.text ?? null]));
  const ok = JSON.stringify(before) === JSON.stringify(after);
  rec("T-05", ok ? "合格（PC参考）" : "不合格", `再読み込み後に下書き（最新の世代）から再開し、カット構成とテロップが一致=${ok}（${after.length}カット）。正常終了扱いのため復旧ダイアログは出ない（表示=${crashDlg}）。再開後はセグメント未リンクで、受け渡しZIPの再読み込みを促す。PWA再起動はiPhoneで要確認`, { before, after });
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
  await pg.mouse.move(h.x + 9, h.y + 40); await pg.mouse.down(); await pg.mouse.move(h.x + 400, h.y + 40, { steps: 10 }); await pg.mouse.up();
  const c02 = await app(pg, () => window.__app.project.cuts.find(c => c.id === "c02"));
  // 全カット削除
  const n = await app(pg, () => window.__app.project.cuts.length);
  let zeroDlg = "";
  for (let i = 0; i < n + 3; i++) {
    while (await pg.isVisible("#dlg[open]")) { const d = await pg.innerText("#dlgBody"); if (d.includes("0件")) zeroDlg = d; await pg.click('#dlgBtns button[value="yes"]'); await pg.waitForTimeout(100); }
    if (!(await app(pg, () => window.__app.project.cuts.length))) break;
    await pg.click("#btnDelete"); await pg.waitForTimeout(150);
  }
  while (await pg.isVisible("#dlg[open]")) { const d = await pg.innerText("#dlgBody"); if (d.includes("0件")) zeroDlg = d; await pg.click('#dlgBtns button[value="yes"]'); await pg.waitForTimeout(100); }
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
  await pg.click('.clip[data-id="c04"]'); await pg.fill("#telopText", "唐辛子をひとつまみ加える"); await pg.click("#detail h3");
  await pg.waitForTimeout(5500); // 自動保存（最大5秒間隔）を待つ
  const before = await app(pg, () => window.__app.project.cuts.map(c => [c.id, c.telop?.text ?? null]));
  // 強制終了：ブラウザのプロセスをSIGKILLする（pagehideは発火しない）
  try { execFileSync("pkill", ["-9", "-f", "--", `--user-data-dir=${dir}`]); } catch {}
  await new Promise(r => setTimeout(r, 1500));
  ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 402, height: 874 } });
  pg = ctx.pages()[0] ?? await ctx.newPage();
  await pg.goto(URL0);
  const dlg = await pg.waitForSelector("#dlg[open]", { timeout: 5000 }).then(() => pg.innerText("#dlgBody")).catch(() => "");
  const shown = /前回の作業を復旧しますか/.test(dlg);
  if (shown) { await pg.click('#dlgBtns button.primary'); await pg.waitForFunction(() => window.__app.project, null, { timeout: 10000 }); }
  const after = await app(pg, () => window.__app.project?.cuts.map(c => [c.id, c.telop?.text ?? null]));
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
  rec("T-16", it.status === "fail" ? "合格（PC参考）" : "未達（仕様確認待ち）", `先頭黒フレームの判定は「${it.status}」：${it.detail}。納品完了ボタンは押せないが、理由は未実施の検品が残っているためで、黒フレームの検出によるものではない`, {});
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
  rec("T-18", out.status === "warn" ? "一部実施（検品関数の単体確認）" : "不合格", `統合ラウドネス -20.0 を与えた場合：${out.status}「${out.detail}」。アプリの書き出しは常にloudnormで-16に合わせるため、通常の操作で-20 LUFSの書き出しは作れない。実ファイルでの確認方法は要相談`, out);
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
  const warnColor = await pg.$eval('.clip[data-id="c02"]', el => el.classList.contains("telopwarn") ? el.innerText : null);
  const ex = await exportNow(pg);
  const it = ex.qc.find(x => x.checkId === "telop-rate-c02");
  const ok = !!warnColor && it?.status === "warn" && /文字\/秒/.test(it.detail);
  rec("T-20", ok ? "合格（PC参考）" : "不合格", `タイムラインの警告色=${!!warnColor}（${warnColor?.replace(/\s+/g, " ")}）、検品リスト：${it?.status}「${it?.detail}」`, {});
  await ctx.close();
});
await T("T-21", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "zoomedge"); await pg.click("#btnStart");
  const ex = await exportNow(pg);
  const it = ex.qc.filter(x => x.id === "zoom-range" && (x.checkId === "zoom-range-c08" || x.status === "pending"));
  const hit = it.find(x => x.checkId === "zoom-range-c08");
  rec("T-21", hit?.status === "warn" ? "合格（PC参考）" : "未達（仕様確認待ち）", `中心 (0.00, 0.00) のカット c08：${hit?.status}「${hit?.detail}」。フレームアウトの判定は未実施：「${it.find(x => x.status === "pending")?.detail}」`, {});
  await ctx.close();
});

// ---------- T-23 ----------
await T("T-23", async () => {
  const { ctx, pg } = await fresh();
  const r2 = await loadZip(pg, "v2");
  const conv = /schemaVersion 2 → 3/.test(r2.report);
  await pg.click("#btnStart");
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.click("#btnSaveJson")]);
  const saved = JSON.parse(fs.readFileSync(await dl.path(), "utf-8"));
  const name = dl.suggestedFilename();
  await ctx.close();
  const b = await fresh();
  const r1 = await loadZip(b.pg, "v1");
  await b.ctx.close();
  rec("T-23", "一部実施（v1変換は仕様確認待ち）", `schemaVersion 2：変換内容の表示=${conv}（「${r2.report.split("\n").find(l => l.includes("2 → 3"))}」）、保存は schemaVersion ${saved.schemaVersion}・summaryScreen.needsRerender=${saved.summaryScreen.needsRerender}、別名「${name}」で書き出し（元ファイルは変更しない）。schemaVersion 1：読み込みを止めた「${r1.report.split("\n").slice(2, 3).join("")}」`, {});
});

// ---------- T-27 ----------
await T("T-27", async () => {
  const { ctx, pg } = await fresh();
  await loadZip(pg, "longtelop"); await pg.click("#btnStart");
  let ex = await exportNow(pg);
  await pg.fill('input[data-note="telop-rate-c02"]', "意図的に長い");
  await pg.click('#qcList button[data-ack="telop-rate-c02"]');
  const acked = await app(pg, () => window.__app.project.qcAcknowledgements.map(a => ({ ...a })));
  await pg.click('.tab[data-screen="edit"]'); await pg.click('.clip[data-id="c02"]');
  await pg.fill("#telopText", "にんにくを潰して刻む"); await pg.click("#detail h3");
  const afterEdit = await app(pg, () => window.__app.project.qcAcknowledgements.map(a => ({ ...a })));
  const ex2 = await exportNow(pg);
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
  const inv1 = afterEdit.find(a => a.checkId === "telop-rate-c02");
  const inv2 = acks2.find(a => a.checkId === sil.checkId);
  const part1 = !!inv1?.invalidatedAt && /テロップ文の修正/.test(inv1.invalidatedReason);
  const part2 = !!inv2?.invalidatedAt && /書き出しの再実行/.test(inv2.invalidatedReason) && unackedAgain;
  rec("T-27", part1 && part2 ? "一部実施（テロップ修正後の再書き出しは焼き込み未実装）" : "不合格",
    `テロップ修正で telop-rate-c02 の記録が失効=${part1}（invalidatedAt ${inv1?.invalidatedAt}、理由「${inv1?.invalidatedReason}」、記録は削除されず残る）。修正後の再書き出しは、焼き込み未実装のためブロックされる（${ex2.blocked}）。silence-range（${sil.checkId}）を確認済みにして書き出しを再実行→失効=${part2}、警告は再び未確認として表示=${unackedAgain}`, { acked, afterEdit, acks2 });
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

for (const id of ["T-06", "T-22", "T-24", "T-25"]) {
  if (ONLY && !ONLY.includes(id)) continue;
  rec(id, "未実施（iPhone実機・実素材が必要）", {
    "T-06": "回転メタデータ付きMOV由来のセグメントが必要（実素材）。アプリ側の読み込み時の向きの照合（tkhd行列）は実装済み",
    "T-22": "iPhone実機で30分連続編集が必要。メモリ逼迫の検出は未実装（仕様確認待ち）",
    "T-24": "実素材の受け渡しZIPが必要（loudnormのdynamic切り替えの確認）",
    "T-25": "実素材の書き出しを本人が耳で確認する。境界フェードの有効化の操作経路は仕様確認待ち",
  }[id]);
}

fs.writeFileSync(`${OUT}/acceptance_results.json`, JSON.stringify({ at: new Date().toISOString(), url: URL0, env: "Chromium（Playwright、ヘッドレス）", results }, null, 1));
await browser.close();
