// ffmpeg.wasm による処理（仕様書 第2.3章、第2.6章、第6.4章、第7.2章）
// - ffprobe は使わない／グローバルオプション（-copyts 等）は使わない
// - 映像：映像のみの ffconcat リスト（stream＋exact_stream_id）で stream copy 連結
// - 音声：各セグメントをデコードし、表示尺のサンプル数で正確に切って連結（不足は apad で無音補完）→ loudnorm 2パス → 1回だけ再エンコード
import { FFmpeg } from "../vendor/ffmpeg/index.js";

export const SR = 48000;
export const SPF = SR / 30; // 1フレームあたりの音声サンプル数（1600）
export const AUDIO_BITRATE = "192k";
const LN = "loudnorm=I=-16:TP=-1.5:LRA=11";
// 固定表（第3.2章）。アプリ内の再エンコード（トリム）に使う
export const ENC_V = ["-c:v", "libx264", "-profile:v", "high", "-level:v", "4.2", "-pix_fmt", "yuv420p",
  "-preset", "veryfast", "-crf", "20", "-r", "30", "-g", "30", "-keyint_min", "16", "-sc_threshold", "0",
  "-video_track_timescale", "15360"];
export const ENC_A = ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", AUDIO_BITRATE, "-ar", "48000", "-ac", "2"];

export class CancelledError extends Error { constructor() { super("キャンセルしました"); this.cancelled = true; } }

export class Engine {
  constructor(base) { this.base = base; this.ff = null; this.log = []; this.onProgress = null; this.cancelled = false; }

  async load() {
    if (this.ff) return;
    const ff = new FFmpeg();
    ff.on("log", ({ message }) => this.log.push(message));
    ff.on("progress", ({ progress }) => this.onProgress?.(progress));
    await ff.load({ coreURL: this.base + "ffmpeg-core.js", wasmURL: this.base + "ffmpeg-core.wasm" });
    this.ff = ff;
  }
  // キャンセル：実行中のffmpegを止めて破棄する（次回は作り直す）
  cancel() { this.cancelled = true; if (this.ff) { try { this.ff.terminate(); } catch {} this.ff = null; } }

  async run(args) {
    if (this.cancelled) throw new CancelledError();
    this.log.push(`$ ffmpeg ${args.join(" ")}`);
    let code;
    try { code = await this.ff.exec(args); } catch (e) { if (this.cancelled) throw new CancelledError(); throw e; }
    if (this.cancelled) throw new CancelledError();
    if (code !== 0) throw new Error(`ffmpegが失敗しました（終了コード ${code}）`);
  }
  // 焼き込み用フォント（第3章：IPA明朝をサブセット化せずに使う）。ffmpegのFSへ1回だけ置く
  async ensureFont(url) {
    if (this.fontLoaded === this.ff) return;
    const r = await fetch(url); if (!r.ok) throw new Error(`フォントを取得できません（${r.status}）`);
    await this.write("ipam.ttf", new Uint8Array(await r.arrayBuffer()));
    this.fontLoaded = this.ff;
  }

  /**
   * カットの再レンダリング（第2.3章、第4章 操作4・5）：segmentBase へズームとテロップを焼き込み、segmentFinal 相当を作る。
   * 表現はPoCの値で固定（Q1・Q3の回答）。ズームの起点は trimInFrame（その時点の倍率1.0）、中心は表示範囲が画面外へ出ないようにクランプ
   * opt: { telop: string|null, zoom: {enabled, ratePerSec, centerX, centerY}, trimInFrame }
   */
  async rerenderCut(src, dst, opt) {
    const vf = [];
    const z = opt.zoom;
    if (z.enabled && z.ratePerSec > 0) {
      const zexpr = `1+${z.ratePerSec}*max(0,on-${opt.trimInFrame})/30`;
      vf.push(`zoompan=z='${zexpr}':x='min(max(iw*${z.centerX}-iw/zoom/2,0),iw-iw/zoom)':y='min(max(ih*${z.centerY}-ih/zoom/2,0),ih-ih/zoom)':d=1:s=1080x1920:fps=30`);
    }
    // v1.4：テロップ帯。bands は [{text, s, e}]（セグメントのフレーム番号。[s, e) の間だけ表示）。ズームの後に重ねる
    const bands = opt.bands || [];
    for (let i = 0; i < bands.length; i++) {
      const t = bands[i];
      await this.write(`telop${i}.txt`, new TextEncoder().encode(t.text));
      vf.push(`drawtext=fontfile=/ipam.ttf:textfile=/telop${i}.txt:expansion=none:fontsize=72:fontcolor=white:borderw=5:bordercolor=black:line_spacing=24:x=64:y=h-th-320:enable='between(n,${t.s},${t.e - 1})'`);
    }
    return this.rerender(src, dst, vf);
  }
  // まとめ画面の再レンダリング（第5章）：segmentBase（背景とレイアウト適用済み）へ lines を焼き込む。値はテスト素材の値で固定（Q2の回答）
  async rerenderSummary(src, dst, lines) {
    const vf = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      await this.write(`line${i}.txt`, new TextEncoder().encode(lines[i]));
      vf.push(`drawtext=fontfile=/ipam.ttf:textfile=/line${i}.txt:expansion=none:fontsize=64:fontcolor=black:x=130:y=${600 + i * 120}`);
    }
    return this.rerender(src, dst, vf);
  }
  async rerender(src, dst, vf) {
    await this.del(dst);
    vf.push("format=yuv420p");
    // 映像だけ固定表で再エンコードし、音声は segmentBase のものをそのまま使う（音声は書き出し時にデコードして連結する）
    await this.run(["-i", src, "-vf", vf.join(","), "-map", "0:v", "-map", "0:a", ...ENC_V, "-c:a", "copy", "-movflags", "+faststart", dst]);
    return await this.read(dst);
  }

  async write(name, u8) { await this.ff.writeFile(name, u8); }
  async read(name) { return await this.ff.readFile(name); }
  async del(name) { try { await this.ff.deleteFile(name); } catch {} }

  // トリム再エンコード（第2.3章）：セグメントの [inF, outF) を固定表のパラメータで再エンコード
  async trimReencode(src, inF, outF, dst) {
    await this.del(dst);
    await this.run(["-i", src,
      "-vf", `trim=start_frame=${inF}:end_frame=${outF},setpts=PTS-STARTPTS`,
      "-af", `apad=whole_len=${outF * SPF},atrim=start_sample=${inF * SPF}:end_sample=${outF * SPF},asetpts=PTS-STARTPTS`,
      ...ENC_V, ...ENC_A, "-movflags", "+faststart", dst]);
    return await this.read(dst);
  }

  // 修正方式の音声グラフ。items: [{ input, inF, outF }]（input は ffmpeg の入力番号）
  audioGraph(items, fade) {
    let g = "", cat = "";
    const n = 720; // 15ミリ秒（48kHz）
    items.forEach((it, i) => {
      const len = (it.outF - it.inF) * SPF;
      let f = `[${it.input}:a]aformat=sample_rates=${SR}:channel_layouts=stereo,apad=whole_len=${it.outF * SPF},atrim=start_sample=${it.inF * SPF}:end_sample=${it.outF * SPF},asetpts=PTS-STARTPTS`;
      if (fade) {
        if (i > 0) f += `,afade=t=in:start_sample=0:nb_samples=${n}`;
        if (i < items.length - 1) f += `,afade=t=out:start_sample=${len - n}:nb_samples=${n}`;
      }
      g += `${f}[s${i}];`; cat += `[s${i}]`;
    });
    return `${g}${cat}concat=n=${items.length}:v=0:a=1[acat];[acat]`;
  }

  async loudMeasure(inputs, graph) {
    const start = this.log.length;
    await this.run([...inputs, "-filter_complex", `${graph}${LN}:print_format=json[aout]`, "-map", "[aout]", "-f", "null", "-"]);
    return parseLoudJson(this.log.slice(start));
  }

  /**
   * 書き出し（第6.4章の固定手順）
   * plan.items: [{ file, inF, outF, segFrames, trimmedFile? }]（file：FS上のセグメント名。trimmedFile：トリム再エンコード済みの映像）
   */
  async export(plan, out, step) {
    const files = [...new Set(plan.items.map(x => x.file))];
    const idx = new Map(files.map((f, i) => [f, i]));
    const segIn = files.flatMap(f => ["-i", f]);
    // 各ファイルの長さ（duration）を表示フレーム数から与え、30fps のフレームグリッド上に累積で並べる（2026-12-08 報告の修正）。
    // duration がないと、連結は次のファイルの開始位置をファイル全体の長さ（音声が映像より長ければ音声の長さ）で決めるため、
    // 継ぎ目ごとに映像の時刻が飛ぶ。累積フレーム数をマイクロ秒に丸めた値の差を使い、丸めの誤差を累積させない。
    let cumF = 0;
    const us = (f) => Math.round(f * 1e6 / 30);
    const entries = plan.items.flatMap(x => {
      const f = x.outF - x.inF, d = us(cumF + f) - us(cumF); cumF += f;
      return [`file '${x.trimmedFile || x.file}'`, `duration ${(d / 1e6).toFixed(6)}`];
    });
    const list = ["ffconcat version 1.0", "stream", "exact_stream_id 1", ...entries].join("\n") + "\n";
    await this.write("list.ffconcat", new TextEncoder().encode(list));
    step?.("音量の測定（loudnorm 1パス目）");
    const g0 = this.audioGraph(plan.items.map(x => ({ ...x, input: idx.get(x.file) })), plan.fade);
    const m = await this.loudMeasure(segIn, g0);
    step?.("連結と音声の書き出し（loudnorm 2パス目、音声の再エンコード1回）");
    const g1 = this.audioGraph(plan.items.map(x => ({ ...x, input: idx.get(x.file) + 1 })), plan.fade);
    const apply = `${LN}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=json`;
    await this.del(out);
    const start = this.log.length;
    await this.run(["-f", "concat", "-safe", "0", "-i", "list.ffconcat", ...segIn,
      "-filter_complex", `${g1}${apply}[aout]`, "-map", "0:v", "-map", "[aout]",
      "-c:v", "copy", ...ENC_A, "-movflags", "+faststart", out]);
    let pass2 = null; try { pass2 = parseLoudJson(this.log.slice(start)); } catch {}
    return { measured: m, pass2, normalizationType: pass2?.normalization_type ?? null };
  }

  // 書き出しファイルの検査用の値（第7.2章・第7.3章）。デコード後の音声実長、無音区間、統合ラウドネス
  async inspect(out) {
    await this.del("pcm.raw");
    await this.run(["-i", out, "-map", "0:a", "-ac", "1", "-ar", String(SR), "-f", "s16le", "pcm.raw"]);
    const raw = await this.read("pcm.raw"); await this.del("pcm.raw");
    const samples = Math.floor(raw.byteLength / 2);
    const start = this.log.length;
    await this.run(["-i", out, "-map", "0:a", "-af", `silencedetect=noise=-40dB:d=0.5,${LN}:print_format=json`, "-f", "null", "-"]);
    const lines = this.log.slice(start);
    const loud = parseLoudJson(lines);
    const silences = []; let cur = null;
    for (const l of lines) {
      let mm = l.match(/silence_start:\s*(-?[\d.]+)/); if (mm) cur = { start: Math.max(0, +mm[1]) };
      mm = l.match(/silence_end:\s*(-?[\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/);
      if (mm && cur) { cur.end = +mm[1]; cur.duration = +mm[2]; silences.push(cur); cur = null; }
    }
    if (cur) cur.toEnd = true, silences.push(cur); // 末尾まで続く無音（終端はファイル末尾）
    return { audioDecodedSamples: samples, audioDecodedMs: samples / SR * 1000, integratedLufs: Number(loud.input_i), loud, silences };
  }

  // 先頭黒フレーム（第7.2章、Q4の回答）：先頭15フレームの平均輝度（YAVG）
  async headLuma(out, n = 15) {
    const start = this.log.length;
    await this.run(["-i", out, "-map", "0:v", "-vf", `trim=end_frame=${n},signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG`, "-f", "null", "-"]);
    return this.log.slice(start).map(l => l.match(/lavfi\.signalstats\.YAVG=([\d.]+)/)).filter(Boolean).map(m => +m[1]);
  }

  // 静止カット（第7.3章、Q6の回答）：指定フレームを縮小した輝度画像として取り出す。frames は昇順・重複なし
  async grabGray(out, frames, w = 54, h = 96) {
    await this.del("grab.raw");
    const sel = frames.map(f => `eq(n,${f})`).join("+");
    // 選んだフレームに連番の時刻を付け直す（固定フレームレートの出力で、フレームが複製されて順番がずれないようにする）
    await this.run(["-i", out, "-map", "0:v", "-vf", `select='${sel}',setpts=N/30/TB,scale=${w}:${h},format=gray`, "-r", "30", "-frames:v", String(frames.length), "-f", "rawvideo", "grab.raw"]);
    const raw = await this.read("grab.raw"); await this.del("grab.raw");
    const sz = w * h, map = new Map();
    if (raw.length !== frames.length * sz) { this.log.push(`grabGray：取り出したフレーム数が一致しません（${raw.length / sz}／${frames.length}）`); return map; }
    frames.forEach((f, i) => map.set(f, raw.subarray(i * sz, (i + 1) * sz)));
    return map;
  }
}

export function parseLoudJson(lines) {
  const i0 = lines.findIndex(l => l.trim() === "{");
  const i1 = lines.findIndex((l, i) => i > i0 && l.trim() === "}");
  if (i0 < 0 || i1 < 0) throw new Error("loudnormの測定結果を取得できませんでした");
  return JSON.parse(lines.slice(i0, i1 + 1).join("\n"));
}
