#!/usr/bin/env python3
"""受け入れテストの結果JSON（tests/acceptance.mjs の出力）から、実装報告の「テスト結果」表を作り、テンプレートへ差し込む。
使い方: make_impl_report.py acceptance_results.json template.md out.md"""
import json, sys

res_path, tpl_path, out_path = sys.argv[1:4]
d = json.load(open(res_path, encoding="utf-8"))
order = [f"T-{i:02d}" for i in range(1, 30)] + ["追加-継ぎ目", "追加-プレビュー境目", "追加-プレビュー境目-iOS模擬", "追加-再生中の選択", "追加-プレビュー音と境目", "追加-下書きとZIP", "追加-帯追従", "追加-apad", "追加-speed", "追加-静止", "追加-タグ", "追加-尺", "追加-gainDb", "追加-フェード", "追加-即時保存", "追加-再開", "追加-改行", "追加-ズーム中心"]
by = {r["id"]: r for r in d["results"]}
rows = ["| 項目 | 結果 | 内容（自動テストの記録） |", "|---|---|---|"]
for k in order:
    r = by.get(k)
    if not r:
        continue
    s = r["summary"].replace("|", "／").replace("\n", " ")
    rows.append(f"| {k} | {r['verdict']} | {s} |")
t = open(tpl_path, encoding="utf-8").read()
t = t.replace("{{RESULTS}}", "\n".join(rows)).replace("{{RUN_AT}}", d["at"]).replace("{{ENV}}", d["env"])
open(out_path, "w", encoding="utf-8").write(t)
print("written", out_path)
