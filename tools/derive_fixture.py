#!/usr/bin/env python3
"""正常版の受け渡しZIPから、JSONだけ・ファイル構成だけを変えた変種を作る（テスト用）。
使い方: derive_fixture.py normal.zip OUT.zip VARIANT
VARIANT: unknownkey missingkey v999 badtrim v3 v2 v1 longtelop zoomedge missing swap qcack speedhigh tagmismatch framemismatch gain
         tov4（schemaVersion 3 のZIPを 4 に変換するだけ。セグメントは変えない）
入力は schemaVersion 4 の正常版（tov4 以外）。"""
import json, sys, zipfile, os
sys.path.insert(0, os.path.dirname(__file__))
from gen_fixture import to_v1, to_v3, to_v4

src, out, var = sys.argv[1:4]
zin = zipfile.ZipFile(src)
p = json.loads(zin.read("project.json"))
drop, replace = set(), {}
if var == "unknownkey": p["cuts"][0]["bgm"] = {"file": "x.mp3"}
elif var == "missingkey": del p["cuts"][1]["speed"]
elif var == "v999": p["schemaVersion"] = 999
elif var == "badtrim": p["cuts"][0]["trimOutFrame"] = 999
elif var == "v3": p = to_v3(p)
elif var == "tov4": p = to_v4(p) if p["schemaVersion"] == 3 else p
elif var == "v2": p = to_v3(p); p["schemaVersion"] = 2; del p["summaryScreen"]["needsRerender"]
elif var == "v1": p = to_v1(p)
elif var == "longtelop": p["telopBands"][1]["text"] = "にんにくを包丁の腹でしっかり潰してから細かく刻んで香りを最大限に引き出す"
elif var == "zoomedge": p["cuts"][7]["zoom"]["centerX"] = 0.0; p["cuts"][7]["zoom"]["centerY"] = 0.0
elif var == "missing": drop.add("segments/c06_final.mp4")
elif var == "swap": replace["segments/c05_final.mp4"] = zin.read("segments/c02_final.mp4")  # 同名・別内容（フレーム数は同じ60）
elif var == "qcack": p["qcAcknowledgements"] = [{"checkId": "telop-rate-b02", "acknowledgedAt": "2026-12-06T11:30:00+09:00", "note": "本人が確認済み"}]
elif var == "speedhigh": p["cuts"][4]["speed"] = 2.0
elif var == "tagmismatch": p["telopBands"][2]["text"] = "ここで香りを出す"  # b03（c03）：タグ（オリーブオイル・炒める）を含まない
elif var == "framemismatch": p["cuts"][0]["segmentDurationFrames"] = 70; p["cuts"][0]["trimOutFrame"] = 70  # 実ファイルは66フレーム
elif var == "gain": p["cuts"][0]["audio"]["gainDb"] = 3
else: raise SystemExit("unknown variant " + var)
with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:
    z.writestr("project.json", json.dumps(p, ensure_ascii=False, indent=2))
    for n in zin.namelist():
        if n == "project.json" or n in drop: continue
        z.writestr(n, replace.get(n) or zin.read(n))
print(out)
