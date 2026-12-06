# リール仕上げエディタ（本実装）

仕様書 v1.4（spec/editor_spec_v1.4_2026-12-06.md）に基づく、iPhone用のPWA。
Claudeが出力した受け渡しZIPを読み込み、本人が5つの操作（並べ替え、削除、前後トリム、テロップ帯の移動・伸縮・文の修正・追加・削除、ズームの調整）で仕上げ、iPhoneのブラウザ内で書き出しと自動検品まで行う。

- 配信：GitHub Pages（無料）。`docs/` を公開する
- 処理：ffmpeg.wasm 0.12.10（シングルスレッド）。ffprobeとグローバルオプションは使わない（第2.6章）
- サーバー、有料API、有料ホスティングは使わない（月額0円）

## 構成
| パス | 内容 |
|---|---|
| docs/index.html, style.css | 3画面（プロジェクト選択、編集、検品・書き出し） |
| docs/js/app.js | 画面と5操作（テロップ帯のレーンを含む）、アンドゥ、自動保存、プレビュー、書き出し |
| docs/js/schema.js | プロジェクトJSONの検証（帯の検証を含む）と旧版の変換（2→3→4。第3.3〜3.5章） |
| docs/js/mp4.js | MP4構造の解析（avcC、stts、stss、mdhd、esds、tkhd、x264 SEI） |
| docs/js/verify.js | 照合1〜3と指紋照合（第6.1章） |
| docs/js/engine.js | 書き出し（修正方式）、トリム再エンコード、再レンダリング（テロップ・ズーム・まとめ画面の焼き込み）、出力の検査 |
| docs/js/qc.js | 自動検品（第7章）と確認済み記録の失効（第3.3章） |
| docs/js/store.js | 自動保存（IndexedDB、世代管理、異常終了の検出） |
| docs/js/zipread.js | 受け渡しZIPの遅延展開（全件をメモリに載せない） |
| tools/gen_fixture.py | テスト用ダミー受け渡しZIPの生成（ネイティブffmpeg。実素材は使わない） |
| tools/derive_fixture.py | JSONだけを変えた異常系ZIPの派生 |
| tests/acceptance.mjs | 受け入れテストのうちPCで実施できるものの自動実行（結果はPC参考） |

## 確認事項の扱い
Q1〜Q17 は仕様書 v1.3 に統合済み。v1.4差分（変更14〜19）と確認事項Q18〜Q26の回答は、仕様書 v1.4 統合版（spec/editor_spec_v1.4_2026-12-06.md）に反映済み。

## テストの実行
```
python3 tools/gen_fixture.py fx/normal.zip            # 正常版（約52MB、schemaVersion 4）
python3 tools/gen_fixture.py fx/vfr.zip vfr           # メディアの変種：vfr param noaudio silence shortaudio blackhead still
python3 tools/derive_fixture.py fx/normal.zip fx/v3.zip v3   # JSONの変種（v3 v2 v1 longtelop tagmismatch qcack など）
(cd docs && python3 -m http.server 8765) &
NODE_PATH=$(npm root -g) node tests/acceptance.mjs fx tests/out
```
