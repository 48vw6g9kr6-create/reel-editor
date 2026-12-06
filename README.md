# リール仕上げエディタ（本実装）

仕様書 v1.2（v1.1＋v1.2差分 変更1〜7＋追加差分 変更8〜13）に基づく、iPhone用のPWA。
Claudeが出力した受け渡しZIPを読み込み、本人が5つの操作（並べ替え、削除、前後トリム、テロップ文の修正、ズームの調整）で仕上げ、iPhoneのブラウザ内で書き出しと自動検品まで行う。

- 配信：GitHub Pages（無料）。`docs/` を公開する
- 処理：ffmpeg.wasm 0.12.10（シングルスレッド）。ffprobeとグローバルオプションは使わない（第2.6章）
- サーバー、有料API、有料ホスティングは使わない（月額0円）

## 構成
| パス | 内容 |
|---|---|
| docs/index.html, style.css | 3画面（プロジェクト選択、編集、検品・書き出し） |
| docs/js/app.js | 画面と5操作、アンドゥ、自動保存、プレビュー、書き出し |
| docs/js/schema.js | プロジェクトJSONの検証と旧版の変換（第3.3〜3.5章） |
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
Q1〜Q15 は本人の回答どおりに実装済み（reports/仕様追記案_確認事項の回答_2026-12-06.md）。仕様書への追記は本人の承認待ち。新しい確認事項 Q16（長いテロップのはみ出し）と Q17（ズーム中心のずれの警告範囲）も同じ文書にあります。

## テストの実行
```
python3 tools/gen_fixture.py fx/normal.zip            # 正常版（約52MB）
python3 tools/gen_fixture.py fx/vfr.zip vfr           # メディアの変種：vfr param noaudio silence shortaudio blackhead still
python3 tools/derive_fixture.py fx/normal.zip fx/v2.zip v2   # JSONの変種
(cd docs && python3 -m http.server 8765) &
NODE_PATH=$(npm root -g) node tests/acceptance.mjs fx tests/out
```
