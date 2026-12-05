// 自動保存（下書き）：IndexedDB に世代を残す（仕様書 第2.5章、第4.4章、第6.3章）
// - 最低3世代のローテーション（本実装は直近5世代を保持）。世代ごとに時刻とカット数を記録
// - カット数が前世代から半減以下になる保存は「異常な変化」として世代を確定させず、本人確認を挟む
const DB = "reel-editor", OS = "generations", KEEP = 5;
const RUNNING = "reel-editor.running";

function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(OS, { keyPath: "seq", autoIncrement: true });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(OS, mode); const s = t.objectStore(OS); let out;
    Promise.resolve(fn(s)).then(v => out = v);
    t.oncomplete = () => { db.close(); res(out); }; t.onerror = () => { db.close(); rej(t.error); };
  });
}
const all = (s) => new Promise((res, rej) => { const r = s.getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function listGenerations() {
  return (await tx("readonly", all)).sort((a, b) => b.seq - a.seq);
}
export async function latestConfirmed() {
  return (await listGenerations()).find(g => g.confirmed) ?? null;
}

/** 世代の保存。戻り値 { saved:true } または { anomaly:true, prev, next }（確定は confirmPending で行う） */
export async function saveGeneration(snapshot) {
  const prev = await latestConfirmed();
  const rec = { savedAt: new Date().toISOString(), cutCount: snapshot.project.cuts.length, totalFrames: snapshot.totalFrames, snapshot };
  if (prev && prev.projectId === snapshot.project.project.id && prev.cutCount > 0 && rec.cutCount <= prev.cutCount / 2) {
    await tx("readwrite", async (s) => {
      for (const g of await all(s)) if (!g.confirmed) s.delete(g.seq); // 未確定は最新の1件だけ残す
      s.add({ ...rec, projectId: snapshot.project.project.id, confirmed: false });
    });
    return { anomaly: true, prev: prev.cutCount, next: rec.cutCount };
  }
  await tx("readwrite", async (s) => {
    const gs = await all(s);
    for (const g of gs) if (!g.confirmed) s.delete(g.seq);
    s.add({ ...rec, projectId: snapshot.project.project.id, confirmed: true });
    const conf = gs.filter(g => g.confirmed).sort((a, b) => b.seq - a.seq);
    for (const g of conf.slice(KEEP - 1)) s.delete(g.seq);
  });
  return { saved: true };
}
export async function confirmPending() {
  await tx("readwrite", async (s) => {
    const gs = await all(s);
    for (const g of gs) if (!g.confirmed) { g.confirmed = true; s.put(g); }
    const conf = gs.filter(g => g.confirmed).sort((a, b) => b.seq - a.seq);
    for (const g of conf.slice(KEEP)) s.delete(g.seq);
  });
}
export async function discardPending() {
  await tx("readwrite", async (s) => { for (const g of await all(s)) if (!g.confirmed) s.delete(g.seq); });
}
export async function clearAll() { await tx("readwrite", (s) => s.clear()); }

// 異常終了の検出：起動中フラグを立て、正常に閉じたとき（pagehide）に下ろす。次回起動時に立っていれば異常終了とみなす
export function markRunning() {
  const crashed = localStorage.getItem(RUNNING) === "1";
  localStorage.setItem(RUNNING, "1");
  addEventListener("pagehide", (e) => { if (!e.persisted) localStorage.removeItem(RUNNING); });
  addEventListener("pageshow", () => localStorage.setItem(RUNNING, "1"));
  return crashed;
}
