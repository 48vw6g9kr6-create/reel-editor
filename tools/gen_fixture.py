#!/usr/bin/env python3
"""テスト用の受け渡しZIP（ダミー素材）を生成する。Claude側のセグメント生成工程（ネイティブffmpeg）を模す。
本人の素材は使わない。固定パラメータは仕様書v1.2 第3.2章の固定表に従う。
既定の出力は schemaVersion 4（v1.4：テロップは telopBands）。

使い方: gen_fixture.py OUT.zip [--variant NAME ...]
variant:
  normal        正常（既定）
  vfr           c03 の segmentFinal をVFRにする（T-07）
  param         c04 の segmentFinal を crf 23 で生成する（T-08：SEI不一致）
  noaudio       summary の segmentFinal から音声トラックを除く（T-08）
  swap          c05 の segmentFinal を別内容の同名ファイルに差し替える（T-14）
  missing       c06 の segmentFinal をZIPから除く（T-15）
  blackhead     c01 の先頭15フレームを黒にする（T-16）
  silence       c07 の音声を全区間無音にする（T-17）
  longtelop     c02 のテロップを長文にする（T-20）
  zoomedge      c08 のズーム中心を (0.0, 0.0) にする（T-21）
  shortaudio    c09 の音声を表示尺より0.2秒短くする（apad確認）
  longaudio     全セグメントの音声を映像より4フレーム（約0.133秒）長くする（継ぎ目の時間伸び再現：2026-12-08 報告）
  v3            schemaVersion 3（テロップをカットに持つ旧形式）で出力する（T-23）
  v2            schemaVersion 2 で出力する（T-23）
  v1            schemaVersion 1 で出力する（T-23）
  unknownkey    未知項目を加える（T-10）
  missingkey    必須項目を欠く（T-10）
  v999          schemaVersion 999（T-09）
  badtrim       trimOutFrame を範囲外にする
  still         c13（表示2.7秒、ズームなし）を動きのない固定画にする（静止カットの確認）
"""
import hashlib, json, os, subprocess, sys, tempfile, zipfile, copy

FONT = os.path.join(os.path.dirname(__file__), "..", "docs", "fonts", "ipam.ttf")
VENC = ["-c:v", "libx264", "-profile:v", "high", "-level:v", "4.2", "-pix_fmt", "yuv420p", "-preset", "veryfast",
        "-crf", "20", "-r", "30", "-fps_mode", "cfr", "-g", "30", "-keyint_min", "16", "-sc_threshold", "0",
        "-video_track_timescale", "15360"]
AENC = ["-c:a", "aac", "-profile:a", "aac_low", "-ar", "48000", "-ac", "2", "-b:a", "192k"]

# (id, frames, speed, telop, tags, zoom rate, center)
CUTS = [
    ("c01", 66, 1.0, "タコを茹でて切る", ["タコ", "茹でる", "切る"], 0.02, (0.5, 0.5)),
    ("c02", 60, 1.0, "にんにくを潰す", ["にんにく", "潰す"], 0.02, (0.5, 0.5)),
    ("c03", 63, 1.0, "オリーブオイルで炒める", ["オリーブオイル", "炒める"], 0.02, (0.5, 0.5)),
    ("c04", 57, 1.0, "唐辛子を加える", ["唐辛子", "加える"], 0.02, (0.5, 0.5)),
    ("c05", 60, 1.5, "タコを入れる", ["タコ", "入れる"], 0.02, (0.5, 0.5)),
    ("c06", 54, 1.0, "トマトを潰す", ["トマト", "潰す"], 0.02, (0.5, 0.5)),
    ("c07", 66, 1.0, "弱火で煮詰める", ["煮詰める", "フライパン"], 0.02, (0.5, 0.5)),
    ("c08", 60, 1.0, "パスタを茹でる", ["パスタ", "茹でる"], 0.02, (0.5, 0.5)),
    ("c09", 57, 1.0, "茹で汁を足す", ["茹で汁", "足す"], 0.02, (0.5, 0.5)),
    ("c10", 66, 1.0, "パンで和える", ["パン", "和える"], 0.02, (0.5, 0.5)),
    ("c11", 60, 1.0, None, ["盛り付け"], 0.02, (0.5, 0.5)),
    ("c12", 66, 1.0, "パセリを散らす", ["パセリ", "散らす"], 0.02, (0.5, 0.5)),
    # c13 は表示2.7秒。テロップ1件の表示秒数の目安（1.4〜2.2秒）を外れるため、正常版ではテロップなしとする
    ("c13", 81, 1.0, None, ["完成", "盛り付け"], 0.0, (0.5, 0.5)),
]
SUMMARY_LINES = ["材料費（1人前・全部込み）", "・タコ 50g：149円", "合計 366円（1人前）"]
COLORS = ["c0392b", "d35400", "f39c12", "16a085", "27ae60", "2980b9", "8e44ad", "2c3e50", "7f8c8d", "e84393", "00b894", "0984e3", "6c5ce7", "444444"]


def ff(args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def esc(t):
    return t.replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'").replace("%", "\\%").replace(",", "\\,")


def make_segment(path, n, frames, label, telop=None, *, crf=None, vfr=False, noaudio=False, black=0, silent=False,
                 audio_short_frames=0, gain=0, summary_lines=None, static=False):
    d = frames / 30
    col = COLORS[(n - 1) % len(COLORS)]
    # 動く要素：drawbox は時刻の変数を使えないため、drawtext の「■」を横に動かす（静止カットの判定に引っかからない程度の動き）
    vf = (f"[0:v]noise=alls=5:allf=t,drawtext=fontfile={FONT}:text='■':fontsize=360:fontcolor=white@0.85:x='mod(t*500\\,1080)-180':y=1000,"
          f"drawtext=fontfile={FONT}:text='{esc(label)}':fontsize=140:fontcolor=white:borderw=6:bordercolor=black:x=(w-tw)/2:y=360,"
          f"drawtext=fontfile={FONT}:text='F %{{frame_num}}':fontsize=80:fontcolor=white:borderw=4:bordercolor=black:x=(w-tw)/2:y=600")
    if static:
        vf = f"[0:v]drawtext=fontfile={FONT}:text='{esc(label)}':fontsize=140:fontcolor=white:borderw=6:bordercolor=black:x=(w-tw)/2:y=360"
    if summary_lines is not None:
        vf = f"[0:v]drawbox=x=80:y=500:w=920:h=900:color=white@0.9:t=fill"
        for i, line in enumerate(summary_lines):
            vf += f",drawtext=fontfile={FONT}:text='{esc(line)}':fontsize=64:fontcolor=black:x=130:y={600 + i * 120}"
    if telop:
        vf += f",drawtext=fontfile={FONT}:text='{esc(telop)}':fontsize=72:fontcolor=white:borderw=5:bordercolor=black:x=64:y=h-th-320"
    if black:
        vf += f",drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='lt(n\\,{black})'"
    if vfr:
        vf += ",settb=1/15360,setpts='if(lt(N\\,30)\\,N*512\\,N*512+256)'"
    if audio_short_frames < 0:  # 音声を長くする場合、-frames:v だと出力全体が映像尺で止まるため trim で映像だけ切る
        vf += f",trim=end_frame={frames}"
    vf += ",format=yuv420p[v]"
    ad = (frames - audio_short_frames) / 30
    vol = (n % 4) * 3 - 3 + gain
    if silent:
        af = f"[1:a]volume=0,aformat=channel_layouts=stereo[a]"
    else:
        af = f"[1:a][2:a]amix=inputs=2:normalize=0,volume={vol}dB,aformat=channel_layouts=stereo[a]"
    venc = list(VENC)
    if crf is not None:
        venc[venc.index("-crf") + 1] = str(crf)
    if vfr:
        venc[venc.index("-fps_mode") + 1] = "passthrough"
        del venc[venc.index("-r"):venc.index("-r") + 2]
        venc += ["-enc_time_base:v", "1/15360"]
    args = ["-f", "lavfi", "-i", f"color=c=0x{col}:s=1080x1920:r=30:d={d + 1}",
            "-f", "lavfi", "-i", f"sine=f={200 + n * 37}:sample_rate=48000:d={ad}",
            "-f", "lavfi", "-i", f"anoisesrc=color=pink:sample_rate=48000:amplitude=0.08:d={ad}:seed={n}",
            "-filter_complex", vf if noaudio else vf + ";" + af, "-map", "[v]"]
    if not noaudio:
        args += ["-map", "[a]", *AENC]
    args += (["-frames:v", str(frames)] if audio_short_frames >= 0 else []) + [*venc, "-movflags", "+faststart", path]
    ff(args)


def digest(path):
    b = open(path, "rb").read()
    return {"sizeBytes": len(b), "sha256": hashlib.sha256(b).hexdigest()}


def main():
    out = sys.argv[1]
    variants = set(sys.argv[2:]) or {"normal"}
    tmp = tempfile.mkdtemp(prefix="fixture_", dir=os.environ.get("FIXTURE_TMP"))
    os.makedirs(f"{tmp}/segments"); os.makedirs(f"{tmp}/thumbs")
    cuts = []
    for i, (cid, frames, speed, telop, tags, rate, (cx, cy)) in enumerate(CUTS, 1):
        if "longtelop" in variants and cid == "c02":
            telop = "にんにくを包丁の腹でしっかり潰してから細かく刻んで香りを最大限に引き出す"
        kw = {}
        if "blackhead" in variants and cid == "c01": kw["black"] = 15
        if "silence" in variants and cid == "c07": kw["silent"] = True
        if "shortaudio" in variants and cid == "c09": kw["audio_short_frames"] = 6
        if "still" in variants and cid == "c13": kw["static"] = True
        if "longaudio" in variants: kw["audio_short_frames"] = -4
        make_segment(f"{tmp}/segments/{cid}_base.mp4", i, frames, cid.upper(), None, **kw)
        fkw = dict(kw)
        if "vfr" in variants and cid == "c03": fkw["vfr"] = True
        if "param" in variants and cid == "c04": fkw["crf"] = 23
        make_segment(f"{tmp}/segments/{cid}_final.mp4", i, frames, cid.upper(), telop, **fkw)
        ff(["-i", f"{tmp}/segments/{cid}_base.mp4", "-frames:v", "1", "-vf", "scale=270:480", f"{tmp}/thumbs/{cid}.jpg"])
        cuts.append({
            "id": cid, "assetId": "a01" if i % 2 else "a02",
            "sourceInFrame": i * 100, "sourceOutFrame": i * 100 + round(frames * speed), "speed": speed,
            "segmentFinal": {"path": f"segments/{cid}_final.mp4", **digest(f"{tmp}/segments/{cid}_final.mp4")},
            "segmentBase": {"path": f"segments/{cid}_base.mp4", **digest(f"{tmp}/segments/{cid}_base.mp4")},
            "segmentDurationFrames": frames, "trimInFrame": 0, "trimOutFrame": frames,
            "thumbnail": f"thumbs/{cid}.jpg", "tags": tags,
            "telop": {"text": telop, "position": "bottom", "align": "left"} if telop else None,
            "zoom": {"enabled": rate > 0, "ratePerSec": rate, "maxScale": 1.06,
                     "centerX": 0.0 if ("zoomedge" in variants and cid == "c08") else cx,
                     "centerY": 0.0 if ("zoomedge" in variants and cid == "c08") else cy},
            "audio": {"gainDb": 0}, "needsRerender": False,
        })
    make_segment(f"{tmp}/segments/summary_base.mp4", 14, 90, "", None, summary_lines=[])
    make_segment(f"{tmp}/segments/summary_final.mp4", 14, 90, "", None, summary_lines=SUMMARY_LINES, noaudio="noaudio" in variants,
                 audio_short_frames=-4 if "longaudio" in variants else 0)
    summary = {"type": "summary", "durationFrames": 90, "backgroundFixed": True,
               "segmentFinal": {"path": "segments/summary_final.mp4", **digest(f"{tmp}/segments/summary_final.mp4")},
               "segmentBase": {"path": "segments/summary_base.mp4", **digest(f"{tmp}/segments/summary_base.mp4")},
               "lines": SUMMARY_LINES, "needsRerender": False}
    proj = {
        "schemaVersion": 3,
        "project": {"id": "fixture_dummy_2026-12-06", "title": "テスト用ダミー（実素材ではない）", "createdBy": "claude",
                    "createdAt": "2026-12-06T10:00:00+09:00", "fps": 30, "canvas": {"width": 1080, "height": 1920},
                    "targetLoudnessLufs": -16,
                    "colorGrade": {"brightnessPct": 20, "contrastPct": 20, "saturationPct": 20, "appliedAt": "segment"},
                    "audioJoin": {"method": "decode-exact", "boundaryCrossfade": {"enabled": False, "durationMs": 30}}},
        "assets": [{"id": "a01", "fileName": "DUMMY_1.MOV", "durationFrames": 1800, "sourceLoudnessLufs": -21.3, "silenceRangesFrames": []},
                   {"id": "a02", "fileName": "DUMMY_2.MOV", "durationFrames": 1800, "sourceLoudnessLufs": -19.8, "silenceRangesFrames": []}],
        "cuts": cuts, "summaryScreen": summary, "qcAcknowledgements": []}
    if "swap" in variants:  # 同名・別内容（JSONの指紋は元のまま）
        make_segment(f"{tmp}/segments/c05_final.mp4", 99, 60, "SWAP", "差し替え")
    if "unknownkey" in variants: proj["cuts"][0]["bgm"] = {"file": "x.mp3"}
    if "missingkey" in variants: del proj["cuts"][1]["speed"]
    if "badtrim" in variants: proj["cuts"][0]["trimOutFrame"] = 999
    if "v999" in variants: proj["schemaVersion"] = 999
    if "v2" in variants:
        proj["schemaVersion"] = 2; del proj["summaryScreen"]["needsRerender"]
    elif "v1" in variants:
        proj = to_v1(proj)
    elif "v3" not in variants and "v999" not in variants:
        proj = to_v4(proj)
    with open(f"{tmp}/project.json", "w", encoding="utf-8") as f:
        json.dump(proj, f, ensure_ascii=False, indent=2)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:
        z.write(f"{tmp}/project.json", "project.json")
        for c in proj["cuts"]:
            for k in ("segmentFinal", "segmentBase"):
                p = c[k]["path"] if isinstance(c[k], dict) else c[k]
                if "missing" in variants and p == "segments/c06_final.mp4": continue
                z.write(f"{tmp}/{p}", p)
            z.write(f"{tmp}/{c['thumbnail']}", c["thumbnail"])
        for k in ("segmentFinal", "segmentBase"):
            s = proj["summaryScreen"].get(k)
            if s: p = s["path"] if isinstance(s, dict) else s; z.write(f"{tmp}/{p}", p)
    print(out, os.path.getsize(out))


def to_v4(p):
    """schemaVersion 3 → 4（仕様書v1.4 変更18 の固定の変換と同じ）：各カットの telop を、そのカットの表示区間の帯にする"""
    q = copy.deepcopy(p); q["schemaVersion"] = 4
    bands, a = [], 0
    for c in q["cuts"]:
        d = c["trimOutFrame"] - c["trimInFrame"]
        t = c.pop("telop")
        if t:
            bands.append({"id": f"b{len(bands) + 1:02d}", "text": t["text"], "startFrame": a, "endFrame": a + d,
                          "position": "bottom", "align": "left", "anchorCutId": c["id"]})
        a += d
    q["telopBands"] = bands
    return q


def to_v3(p):
    """schemaVersion 4 → 3（テスト用の逆変換）：帯の区間がカットの表示区間と一致するものだけを、そのカットの telop に戻す"""
    q = copy.deepcopy(p); q["schemaVersion"] = 3
    a, by = 0, {}
    for c in q["cuts"]:
        d = c["trimOutFrame"] - c["trimInFrame"]; by[c["id"]] = (a, a + d); a += d
    tel = {b["anchorCutId"]: b for b in q.pop("telopBands") if by.get(b["anchorCutId"]) == (b["startFrame"], b["endFrame"])}
    cuts = []
    for c in q["cuts"]:
        b = tel.get(c["id"])
        n = {}
        for k, v in c.items():
            n[k] = v
            if k == "tags": n["telop"] = {"text": b["text"], "position": "bottom", "align": "left"} if b else None
        cuts.append(n)
    q["cuts"] = cuts
    return q


def to_v1(p):
    """v1形式（仕様書v1 第3.4章の実例の構造）。v1→v2 の変換規定の確認用"""
    q = copy.deepcopy(p if p["schemaVersion"] <= 3 else to_v3(p)); q["schemaVersion"] = 1
    del q["project"]["audioJoin"]; del q["qcAcknowledgements"]
    for a in q["assets"]:
        a["sizeBytes"] = 100000000; a["durationMs"] = round(a.pop("durationFrames") * 1000 / 30)
        a["silenceRangesMs"] = []; del a["silenceRangesFrames"]
    for c in q["cuts"]:
        c["sourceInMs"] = round(c.pop("sourceInFrame") * 1000 / 30); c["sourceOutMs"] = round(c.pop("sourceOutFrame") * 1000 / 30)
        c["segmentFinal"] = c["segmentFinal"]["path"]; c["segmentBase"] = c["segmentBase"]["path"]
        c["segmentDurationMs"] = round(c.pop("segmentDurationFrames") * 1000 / 30)
        c["trimInMs"] = round(c.pop("trimInFrame") * 1000 / 30); c["trimOutMs"] = round(c.pop("trimOutFrame") * 1000 / 30)
        del c["tags"]; c["audio"] = {"gainDb": 0, "fadeInMs": 0, "fadeOutMs": 0}
    s = q["summaryScreen"]
    s["durationMs"] = 3000; del s["durationFrames"]; s["segmentFinal"] = s["segmentFinal"]["path"]
    del s["segmentBase"]; del s["needsRerender"]
    return q


if __name__ == "__main__":
    main()
