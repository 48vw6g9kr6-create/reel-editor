// 受け渡しZIPの遅延展開（第3.1章、第6.1章「セグメントは全件をメモリに載せない」）
// 中央ディレクトリだけを先に読み、各ファイルは必要になった時点で File.slice から取り出す。
import { inflateSync } from "../vendor/fflate.js";

const td = new TextDecoder("utf-8");

async function readSlice(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

export async function openZip(blob) {
  const tailLen = Math.min(blob.size, 65557);
  const tail = await readSlice(blob, blob.size - tailLen, blob.size);
  const dvt = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (dvt.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("ZIPファイルとして読めません（終端レコードがありません）");
  const count = dvt.getUint16(eocd + 10, true);
  const cdSize = dvt.getUint32(eocd + 12, true), cdOff = dvt.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff || count === 0xffff) throw new Error("ZIP64形式には対応していません");
  const cd = await readSlice(blob, cdOff, cdOff + cdSize);
  const dv = new DataView(cd.buffer);
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("ZIPの中央ディレクトリが壊れています");
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
    const nLen = dv.getUint16(p + 28, true), xLen = dv.getUint16(p + 30, true), cLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = td.decode(cd.subarray(p + 46, p + 46 + nLen));
    if (!name.endsWith("/")) entries.set(name, { name, method, compSize, size, local });
    p += 46 + nLen + xLen + cLen;
  }
  return {
    size: blob.size,
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    entry: (name) => entries.get(name),
    async read(name) {
      const e = entries.get(name);
      if (!e) throw new Error(`ZIP内にありません：${name}`);
      const h = await readSlice(blob, e.local, e.local + 30);
      const hv = new DataView(h.buffer);
      if (hv.getUint32(0, true) !== 0x04034b50) throw new Error(`ZIPのローカルヘッダが壊れています：${name}`);
      const start = e.local + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
      const data = await readSlice(blob, start, start + e.compSize);
      if (e.method === 0) return data;
      if (e.method === 8) return inflateSync(data, { out: new Uint8Array(e.size) });
      throw new Error(`未対応の圧縮方式です（${e.method}）：${name}`);
    },
  };
}
