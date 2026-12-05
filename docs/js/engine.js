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
    const list = ["ffconcat version 1.0", "stream", "exact_stream_id 1", ...plan.items.map(x => `file '${x.trimmedFile || x.file}'`)].join("\n") + "\n";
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
}

export function parseLoudJson(lines) {
  const i0 = lines.findIndex(l => l.trim() === "{");
  const i1 = lines.findIndex((l, i) => i > i0 && l.trim() === "}");
  if (i0 < 0 || i1 < 0) throw new Error("loudnormの測定結果を取得できませんでした");
  return JSON.parse(lines.slice(i0, i1 + 1).join("\n"));
}
