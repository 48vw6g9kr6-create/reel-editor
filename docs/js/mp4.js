// MP4構造の解析（仕様書 第2.6章：ffprobeは使わない）
// 照合1〜3（第6.1章）の読み取り元：avcC（profile/level/chroma_format_idc/bit depth）、stts（fps/CFR）、
// stss（GOP）、mdhd（timescale）、mp4a/esds（音声コーデック/サンプルレート/チャンネル）、先頭サンプルのSEI（x264オプション）
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf"]);

function boxes(dv, start, end, cb) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    const type = String.fromCharCode(dv.getUint8(p + 4), dv.getUint8(p + 5), dv.getUint8(p + 6), dv.getUint8(p + 7));
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    cb(type, p + hdr, p + size);
    p += size;
  }
}

// esds 内の記述子（タグ＋可変長サイズ）
function descriptors(u8, start, end, cb) {
  let p = start;
  while (p + 2 <= end) {
    const tag = u8[p++]; let len = 0, b;
    do { b = u8[p++]; len = (len << 7) | (b & 0x7f); } while (b & 0x80 && p < end);
    cb(tag, p, Math.min(p + len, end));
    p += len;
  }
}

function parseEsds(u8, b, end) {
  const r = {};
  descriptors(u8, b + 4, end, (tag, s, e) => {
    if (tag !== 3) return; // ES_Descriptor
    let p = s + 2; const flags = u8[p++];
    if (flags & 0x80) p += 2; if (flags & 0x40) p += 1 + u8[p]; if (flags & 0x20) p += 2;
    descriptors(u8, p, e, (t2, s2, e2) => {
      if (t2 !== 4) return; // DecoderConfigDescriptor
      r.objectTypeIndication = u8[s2];
      descriptors(u8, s2 + 13, e2, (t3, s3) => {
        if (t3 !== 5) return; // DecoderSpecificInfo（AudioSpecificConfig）
        const bits = (u8[s3] << 8) | u8[s3 + 1];
        r.audioObjectType = bits >> 11;
        r.samplingFrequencyIndex = (bits >> 7) & 0xf;
        r.channelConfiguration = (bits >> 3) & 0xf;
      });
    });
  });
  const SF = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  if (r.samplingFrequencyIndex != null) r.ascSampleRate = SF[r.samplingFrequencyIndex] ?? null;
  return r;
}

// avcC：SPS/PPS と High系の拡張（chroma_format_idc、bit depth）
function parseAvcC(u8, b, end) {
  const raw = u8.slice(b, end);
  const r = { raw, profileIdc: raw[1], compat: raw[2], levelIdc: raw[3], lengthSize: (raw[4] & 3) + 1 };
  let p = 5; const nSps = raw[p++] & 0x1f; r.sps = [];
  for (let i = 0; i < nSps; i++) { const l = (raw[p] << 8) | raw[p + 1]; r.sps.push(raw.slice(p + 2, p + 2 + l)); p += 2 + l; }
  const nPps = raw[p++]; r.pps = [];
  for (let i = 0; i < nPps; i++) { const l = (raw[p] << 8) | raw[p + 1]; r.pps.push(raw.slice(p + 2, p + 2 + l)); p += 2 + l; }
  if ([100, 110, 122, 144].includes(r.profileIdc) && p + 3 <= raw.length) {
    r.chromaFormatIdc = raw[p] & 3; r.bitDepthLuma = (raw[p + 1] & 7) + 8; r.bitDepthChroma = (raw[p + 2] & 7) + 8;
  }
  return r;
}

const unescapeRbsp = (u8) => {
  const out = []; let z = 0;
  for (const x of u8) { if (z >= 2 && x === 3) { z = 0; continue; } out.push(x); z = x === 0 ? z + 1 : 0; }
  return Uint8Array.from(out);
};

// SEI（user_data_unregistered）から x264 のオプション文字列を取り出す
function x264FromSample(sample, lengthSize) {
  let p = 0;
  while (p + lengthSize <= sample.length) {
    let n = 0; for (let i = 0; i < lengthSize; i++) n = n * 256 + sample[p + i];
    const nal = sample.subarray(p + lengthSize, p + lengthSize + n); p += lengthSize + n;
    if ((nal[0] & 0x1f) !== 6) continue;
    const s = unescapeRbsp(nal.subarray(1));
    let q = 0;
    while (q < s.length - 1) {
      let type = 0, size = 0;
      while (s[q] === 0xff) { type += 255; q++; } type += s[q++];
      while (s[q] === 0xff) { size += 255; q++; } size += s[q++];
      if (type === 5) {
        const txt = new TextDecoder("latin1").decode(s.subarray(q + 16, q + size)).replace(/\0+$/, "");
        if (txt.startsWith("x264")) return txt;
      }
      q += size;
    }
  }
  return null;
}

export function parseX264(str) {
  if (!str) return null;
  const i = str.indexOf("options: ");
  const version = i >= 0 ? str.slice(0, i).trim() : str;
  const options = {};
  if (i >= 0) for (const kv of str.slice(i + 9).trim().split(/\s+/)) {
    const j = kv.indexOf("="); if (j > 0) options[kv.slice(0, j)] = kv.slice(j + 1); else options[kv] = "";
  }
  return { version, options };
}

export function mp4info(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = { movie: null, tracks: [], hasMoov: false, hasMdat: false };
  let trak = null;
  const walk = (s, e, depth) => boxes(dv, s, e, (type, b, end) => {
    const v = dv.getUint8(b);
    if (depth === 0 && type === "moov") out.hasMoov = true;
    if (depth === 0 && type === "mdat") out.hasMdat = true;
    if (type === "mvhd") {
      const ts = v === 1 ? dv.getUint32(b + 20) : dv.getUint32(b + 12);
      const du = v === 1 ? Number(dv.getBigUint64(b + 24)) : dv.getUint32(b + 16);
      out.movie = { timescale: ts, duration: du, durationMs: du / ts * 1000 };
    } else if (type === "trak") {
      trak = { edits: [] }; out.tracks.push(trak); walk(b, end, depth + 1);
    } else if (type === "tkhd") {
      const m = b + (v === 1 ? 52 : 40); // matrix（9×32bit）
      trak.matrix = Array.from({ length: 9 }, (_, k) => dv.getInt32(m + k * 4));
      trak.tkhdWidth = dv.getUint32(m + 36) / 65536; trak.tkhdHeight = dv.getUint32(m + 40) / 65536;
    } else if (type === "mdhd") {
      const ts = v === 1 ? dv.getUint32(b + 20) : dv.getUint32(b + 12);
      const du = v === 1 ? Number(dv.getBigUint64(b + 24)) : dv.getUint32(b + 16);
      Object.assign(trak, { timescale: ts, duration: du, durationMs: du / ts * 1000 });
    } else if (type === "hdlr") {
      trak.handler = String.fromCharCode(...u8.subarray(b + 8, b + 12));
    } else if (type === "elst") {
      const n = dv.getUint32(b + 4); let p = b + 8;
      for (let i = 0; i < n; i++) {
        if (v === 1) { trak.edits.push({ segDur: Number(dv.getBigUint64(p)), mediaTime: Number(dv.getBigInt64(p + 8)) }); p += 20; }
        else { trak.edits.push({ segDur: dv.getUint32(p), mediaTime: dv.getInt32(p + 4) }); p += 12; }
      }
    } else if (type === "stsd") {
      const ep = b + 8; const esz = dv.getUint32(ep); const fmt = String.fromCharCode(...u8.subarray(ep + 4, ep + 8));
      trak.codec = fmt; trak.sampleEntries = dv.getUint32(b + 4);
      if (fmt === "avc1" || fmt === "avc3") {
        trak.width = dv.getUint16(ep + 8 + 24); trak.height = dv.getUint16(ep + 8 + 26);
        boxes(dv, ep + 8 + 78, ep + esz, (t2, b2, e2) => { if (t2 === "avcC") trak.avcC = parseAvcC(u8, b2, e2); });
      } else if (fmt === "mp4a") {
        trak.channels = dv.getUint16(ep + 8 + 16); trak.sampleRate = dv.getUint32(ep + 8 + 24) >>> 16;
        boxes(dv, ep + 8 + 28, ep + esz, (t2, b2, e2) => { if (t2 === "esds") trak.esds = parseEsds(u8, b2, e2); });
      }
    } else if (type === "stts") {
      const n = dv.getUint32(b + 4); const deltas = {}; let count = 0;
      for (let i = 0; i < n; i++) { const c = dv.getUint32(b + 8 + i * 8), d = dv.getUint32(b + 12 + i * 8); deltas[d] = (deltas[d] || 0) + c; count += c; }
      trak.sttsDeltas = deltas; trak.sampleCount = count;
    } else if (type === "stss") {
      const n = dv.getUint32(b + 4); trak.syncSamples = [];
      for (let i = 0; i < n; i++) trak.syncSamples.push(dv.getUint32(b + 8 + i * 4));
    } else if (type === "stsz") {
      const fixed = dv.getUint32(b + 4), n = dv.getUint32(b + 8);
      trak.sampleSizes = fixed ? new Array(n).fill(fixed) : Array.from({ length: n }, (_, i) => dv.getUint32(b + 12 + i * 4));
    } else if (type === "stco" || type === "co64") {
      const n = dv.getUint32(b + 4); trak.chunkOffsets = [];
      for (let i = 0; i < n; i++) trak.chunkOffsets.push(type === "stco" ? dv.getUint32(b + 8 + i * 4) : Number(dv.getBigUint64(b + 8 + i * 8)));
    } else if (CONTAINERS.has(type)) walk(b, end, depth + 1);
  });
  walk(0, u8.byteLength, 0);
  for (const t of out.tracks) {
    t.type = t.handler === "vide" ? "video" : t.handler === "soun" ? "audio" : t.handler;
    if (t.sttsDeltas) {
      const ds = Object.keys(t.sttsDeltas).map(Number);
      t.cfr = ds.length === 1; t.fps = ds.length === 1 ? t.timescale / ds[0] : null;
    }
    if (out.movie && t.edits.length) t.editDurationMs = t.edits.filter(e => e.mediaTime !== -1).reduce((s, e) => s + e.segDur, 0) / out.movie.timescale * 1000;
    if (out.movie) t.leadingEmptyMs = t.edits.filter(e => e.mediaTime === -1).reduce((s, e) => s + e.segDur, 0) / out.movie.timescale * 1000;
    if (t.sampleSizes) t.totalSampleBytes = t.sampleSizes.reduce((a, b) => a + b, 0);
    if (t.syncSamples) {
      const gaps = []; for (let i = 1; i < t.syncSamples.length; i++) gaps.push(t.syncSamples[i] - t.syncSamples[i - 1]);
      t.gopIntervals = gaps;
    }
    if (t.type === "video" && t.avcC && t.chunkOffsets?.length && t.sampleSizes?.length) {
      const off = t.chunkOffsets[0], len = t.sampleSizes[0];
      if (off + len <= u8.byteLength) {
        t.x264 = x264FromSample(u8.subarray(off, off + len), t.avcC.lengthSize);
        t.x264Parsed = parseX264(t.x264);
      }
    }
  }
  return out;
}

export const eqBytes = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);
export const hex = (u8) => Array.from(u8, x => x.toString(16).padStart(2, "0")).join("");
