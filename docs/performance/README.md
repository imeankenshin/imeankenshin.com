# 公開サイトの速度調査（2026-11-09）

## 結論

公開HTMLのキャッシュが未設定で、毎回 Singapore の Worker と CMS を経由していた。
Workers Cache を有効化し、匿名の公開ページは Worker の手前で配信するように変更した。
Cloudflare + Hyperdrive + PostgreSQL + R2 は維持。DBや記事の移行はしていない。

**キャッシュが空の初回アクセスは引き続き遅い。** デプロイ直後・公開直後の削除・
未訪問の配信拠点・キャッシュの退避などでは SSR が必要になる。
クエリ文字列もキャッシュキーに含まれるため、`utm_*`、`fbclid`、`gclid`などの追跡パラメータが
クリックごとに変わるSNS経由の訪問でもMISSになる。今回のHIT統計は追跡パラメータ付きURLを計測していない。
現状はキーの正規化を行っていない。導入する場合も、ページ送りの`cursor`、`_preview`、`_edit`は保持する必要がある。
「どの初回アクセスも必ず高速」という要件なら、下記の静的公開への分離を推奨する。

## 計測方法と根拠

同じマシンから `curl` でトップを10回 GET。クエリでキャッシュ回避はせず、
毎回別の接続で TTFB（HTMLの最初のバイトが届くまで）を測定した。
これはブラウザの LCP やページ全体の読み込み時間の計測ではない。
接続先の `cf-ray` は NRT、`cf-placement` は `remote-SIN`。
10サンプルの p95 は最大値と同じで、長期の性能保証ではない。

- 変更前: [before.jsonl](before.jsonl)。中央値309ms、p95 1,268ms。全てHTMLキャッシュのHIT表示なし。
- 最初のデプロイ後: [after-cold.jsonl](after-cold.jsonl)。最初はMISSで1,288ms、次のリクエストはHITで73ms。
- 最終デプロイ後のHIT 10回: [after.jsonl](after.jsonl)。中央値68ms、p95 97ms、全てHIT。
- 最終デプロイ後の初回MISS: [first-request.jsonl](first-request.jsonl)。1,225ms。この1回は上記のHIT統計に含めていない。

変更前と比べてHITの中央値は約78%、p95は約92%短縮した。
ただし初回MISSまで含めた最初の11回では、p95は1,225msとなる。
初回の改善まで達成したとは扱わない。
`/posts`、`/posts/hello-world`、`/about` も本番で200応答を確認しキャッシュを埋めたが、
初回MISSでは約1.12〜1.96秒かかった。

適用したWorkerバージョン: `a68741e1-6570-47ff-884f-f5c9c4953326`。

通常の応答例ではページ描画15〜25ms、DB時間合計32〜89ms。
遅い応答では `setup`、`rt` が現れ、CMS初期化で約188〜233ms、
初期化内のDB関連処理に約163〜191msを使っていた。
さらにネットワーク・Worker起動等の待ち時間がある。
Server-TimingのDB合計は並列クエリも含み、各時間を単純に足すことはできない。
キャッシュHITには保存時のServer-Timingが残るので、HIT時にDB処理が再実行されたとは解釈しない。

Neonの休止復帰、Workerコードの読み込み、配信経路それぞれの寄与率はこの計測だけでは断定できない。
「Neonだけが原因」「DBを変えれば解決」とする根拠は得られていない。

## 実装

- Astro標準の `cacheCloudflare()` を登録。ビルド結果（`.cloudflare/output/v1/workers/default/worker.config.json`）の `cache.enabled = true` を確認。
- 公開6ルートに `maxAge: 300, swr: 86400`。5分後は既存HTMLを返しながら再生成でき、訪問の間隔が空いても最大1日はstaleを使える。
- コレクションと既存のクエリヒントで、記事・ページ・設定・メニュー・タクソノミーの更新時にキャッシュを削除。タグ一覧・記事詳細が表示するターム名にもタグを付与。
- サイトマップには専用ルールを設定し、posts/pages/設定の変更でキャッシュを削除する。robots.txtはDB障害時にも200で縮退応答するため保存しない。
- `toolbar: "client"` でキャッシュ済みページでも編集導線を表示。
- 描画完了後のミドルウェアで `_preview` / `_edit` と400以上の応答をキャッシュ対象外にする。ヘッダー変更前に応答を複製する。
- 管理用URLはEmDashの標準処理に任せ、メディアのブラウザキャッシュを保持する。`/_image` にはページ用のキャッシュ設定を適用しない。
- ブラウザへ長期間HTMLを固定する `Cache-Control: max-age` は追加しない。
- 公開ページは `Accept: text/markdown` に Markdown 版を返す（`src/middleware.ts`）。Workers Cache は `Vary` の値を正規化せず生の `Accept` でキーを分けるため、HTML もブラウザごとの `Accept` 文字列ごとに別のキャッシュになり、初回MISSが増える。正規化には Worker の前段にキャッシュなしのエントリポイントを置く構成が必要だが、予約公開（cron）からの purge が内側のキャッシュに届かなくなるため採らなかった。

無効な `_preview` トークンの応答は、標準処理だけでは `Cloudflare-CDN-Cache-Control: public` に戻るケースをローカルで再現した。
追加のミドルウェアにより `no-store` に固定し、本番で繰り返しても `BYPASS` になることを確認した。

通常の公開・編集ではEmDashがキャッシュを削除する。ただしpurgeにはレート制限があり、
失敗した場合は即時反映を保証できない。5分後のアクセスで再検証されるが、
再生成も失敗し続ける場合は最大24時間5分まで古いHTMLが残り得る。
削除の厳密な即時反映が必要なサイトでは、staleの期間を短くするか配信方式を見直す。

## 検証

```bash
pnpm build
pnpm perf
SAMPLES=20 MAX_P95_MS=500 pnpm perf https://imeankenshin.com/posts
# 別ターミナルでビルド済みサイトを pnpm preview（astro preview）で起動してから:
pnpm cache:check http://localhost:4321
```

ビルド成功。独立した一時PostgreSQLと `wrangler dev` で、公開6ルートの200応答・
TTL・タグを確認した。`check-cache.mjs` が自動検証する公開ページは `/` と `/posts` で、
記事詳細・固定ページ・カテゴリ・タグの各代表URLは初回調査時に手動で確認した。
スクリプトではサイトマップ類の必要タグの包含と、プレビュー・編集・管理画面・404の `no-store` も確認する。
ローカル専用の登録済みOAuthクライアント（redirect URI: `http://localhost/callback`）とR2メディアを用意した場合は、
`CACHE_CHECK_OAUTH_CLIENT_ID` と `CACHE_CHECK_MEDIA_KEY` を指定するとOAuthの302応答とメディアのキャッシュ方針・ETagによる304も検証する。
レビュー修正時にはこれらの一時データを用いて実際に検証した。メディアのブラウザキャッシュは保持される。
`CACHE_CHECK_IMAGE_SRC` にローカルR2上の画像URLを指定すると、`/_image` の200応答にページ用TTLと`pages`タグが付かず、画像自身のブラウザキャッシュ方針は保持されることも検証する。
画像の除外処理をビルド済みコードから一時的に外すとこの検証が失敗し、復元すると成功することも確認した。
`check-cache.mjs` はプレビューがキャッシュ可能になる不具合に対して失敗することも確認した。
ローカルではCDN自体のHITを証明できないため、HIT/BYPASSは本番でも確認した。
レビュー修正では、空コレクションのサイトマップが404で保存されないことと、公開記事・ページを入れたサイトマップに必要なタグが付くことも確認した。
管理画面から実際に記事を変更する検証は行っていない。公開時のpurgeはEmDash標準実装に依存する。

初回調査時の `pnpm typecheck` は既存の依存関係で `@astrojs/astro2tsx` のロードに失敗
（`@emnapi/core` 1.11.3 と `@emnapi/runtime` 2.0.0-beta.2 の組み合わせで
`this.bridge.setLastError is not a function`）。今回の変更では依存関係・lockfileは変更していない。
型チェック成功とは扱わない。

その後、mainのデプロイ自動化（#3）を取り込んだ際に、main側のWASMランタイムのoverrideと依存関係修正も統合した。
統合後の `pnpm typecheck` は18ファイルでエラー・警告ともに0件、`pnpm test` は4件成功した。

## 構成を見直す場合

| 案                                | 期待できること                                     | 制約・判断                                                                                               |
| --------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 現構成 + HTMLキャッシュ（今回）   | HITでCMS・DB・Singaporeへの処理往復を省略          | 変更が小さく、管理画面と即時公開を維持。まず実測を継続                                                   |
| 公開面を静的HTMLとしてCMSから分離 | MISSでもCMS/DBの起動を待たず配信できる             | 初回速度まで重視する場合の次候補。公開時の生成、削除、予約公開、プレビュー、検索を別途設計する必要がある |
| EmDash + D1へ移行                 | Hyperdrive・外部PostgreSQLの構成を減らせる可能性   | データ移行と互換性の検証が必要。CMS起動コストは残るため、速度改善量は未検証                              |
| 常時起動のNode + 同居DB           | Workerの起動と外部DB接続のばらつきを減らせる可能性 | サーバー運用・バックアップが必要。公開HTMLのCDN配信は併用したい                                          |

上の速度面の期待は構成からの推論で、移行先のベンチマークではない。
厳密な初回速度が必要なら、EmDash側の `output: "server"` は維持し、別の公開用プロジェクトへ静的スナップショットを生成する。
CMSルートをそのまま `prerender` にする変更はしない。

## 参照した公式資料

- [Astro Route caching](https://docs.astro.build/en/guides/caching/)
- [EmDash Route Caching](https://docs.emdashcms.com/deployment/route-caching/)
- [EmDash Cloudflare](https://docs.emdashcms.com/deployment/cloudflare/)
- [Cloudflare Workers Cache](https://developers.cloudflare.com/workers/cache/)

## キャッシュ MISS の再調査（2026-12-19）

```bash
PERF_PAIRS=1 SAMPLES=6 pnpm perf
PERF_PAIRS=1 SAMPLES=6 pnpm perf https://imeankenshin.com/posts
```

公開 URL にペアごとに異なる `utm_source` を追加し、同じ URL に別接続で 2 回 GET する。
リクエスト数は SAMPLES の 2 倍。先頭のリクエストだけで p95 を判定し、先頭に MISS 以外が混ざるか、
いずれかが 200 以外でも失敗する。通常の `pnpm perf` は従来どおり URL を変えない。
`byResponse` は順番に関係なく実際の応答を分類する。MISS でも Worker や DB の再起動は強制できない。
EmDash 1.8 の初期化時だけ出る `rt.db` があれば missWithInit、これがなく `rt;dur=0` なら
missWarm、それ以外の MISS は missUnknown。HIT の Server-Timing は保存時の値なので集計しない。

[計測値](cold-requests.csv) は NRT からトップ 12 ペア、/posts 6 ペア。HTML の MISS は全て remote-SIN。
静的配信の参考に favicon 6 回（初回のみ）と CSS 6 ペアも計測した。pair はパスごとの番号。
TTFB の p50 はスクリプトと同じ nearest rank で算出した。

| 応答                         | 件数 | p50    | 範囲        |
| ---------------------------- | ---- | ------ | ----------- |
| HTML MISS、EmDash 初期化あり | 11   | 700 ms | 572–1251 ms |
| HTML MISS、初期化済み        | 7    | 226 ms | 213–280 ms  |
| HTML HIT                     | 18   | 74 ms  | 52–98 ms    |
| 静的ファイル MISS            | 12   | 98 ms  | 70–362 ms   |

初期化ありの各 TTFB から EmDash ミドルウェア全体（mw）を引いた残りの p50 は 559 ms。
これには接続、配信経路、Worker 起動などが含まれ、内訳はこの計測からは分からない。
rt.db は rt に、rt と render は mw に含まれる。DB や描画だけを短縮しても目標の 70 ms には届かない。

次の検証候補はプレビュー環境で同じトップ HTML を静的アセットとして別 URL に置き、
同じ拠点から両方の MISS を交互に測ること。上の静的ファイルは内容もサイズも異なり、HTML の実測ではない。
本番採用には、更新・削除・予約公開の反映、プレビューの隔離、Markdown との出し分けも検証する。

## 静的 HTML のローカルプレビュー検証（2026-12-19）

`pnpm build --mode preview` の生成物だけに Hyperdrive のローカル接続先（独立した PostgreSQL 17）を設定し、
`astro preview` で初期化を済ませた。匿名 GET で取得したトップを生成物の
`assets/static-test/index.html` に置き、生成物の `_headers` で `/static-test/*` に
`X-Robots-Tag: noindex, nofollow` と識別用の `X-Static-Test: 1` を追加した。
静的配信ではプレビュー用 Worker を通らないため、noindex は別途必要になる。

[全 96 件の計測値](static-preview.csv)。各条件で 12 回サーバーを再起動。
各回で `/` と `/static-test/` を交互に 2 周し、先に読むパスを毎回入れ替えた。
毎回別接続で異なる utm_source と `Accept: text/html` を送信。すべて 200、noindex、
同一内容（108,689 バイト）。EmDash の初回だけ rt.db があり、静的応答に Server-Timing はなかった。
以下は TTFB の中央値（偶数件では中央 2 件の平均）。

| 条件                                                  | 各経路の件数 |    EmDash | 静的 HTML |     比率 |
| ----------------------------------------------------- | -----------: | --------: | --------: | -------: |
| 再起動直後の最初の 1 件のみ（local、order 1）         |            6 | 311.58 ms | 234.82 ms |  1.33 倍 |
| favicon を先に取得、各経路の初回（primed、order 1–2） |           12 |  77.10 ms |   4.77 ms | 16.15 倍 |
| 同じプロセスで各経路の 2 回目（primed、order 3–4）    |           12 |  22.87 ms |   3.92 ms |  5.84 倍 |

ローカルでは静的応答がすべて HIT と表示された。favicon の先読みはシミュレーター起動の
影響を減らすため。実際の配信拠点での MISS、TLS、Singapore への往復は測れていない。
この結果から本番での 10 倍の改善は判断できない。検証用 HTML はビルドし直して削除した。

## Cloudflare PR プレビューでの静的 HTML 検証（2026-12-19）

[PR #40](https://github.com/imeankenshin/imeankenshin.com/pull/40) の 038da80 で
[96 件を計測](hosted-preview.csv)。NRT から各回新しい utm_source を使い、
`/` と `/static-test/` を交互に 2 周、先に読むパスは毎回入れ替えた。
各 GET は別接続で Accept は text/html。全件 200、noindex、109,380 バイトで内容も一致。
静的配信は X-Static-Test: 1 と Server-Timing がないことで確認した。
初回は全件 MISS。init 列は MISS に rt.db があった場合のみ 1。再訪は EmDash が HIT、静的 HTML が REVALIDATED。

| 条件                   | ペア数 | EmDash 中央値 | 静的 HTML 中央値 | 中央値の比 |
| ---------------------- | -----: | ------------: | ---------------: | ---------: |
| MISS 全体              |     24 |        397 ms |           117 ms |    3.40 倍 |
| うち EmDash 初期化あり |     11 |      1,005 ms |           127 ms |    7.93 倍 |
| うち初期化済み         |     13 |        255 ms |           114 ms |    2.24 倍 |
| 再訪                   |     24 |         80 ms |            94 ms |    0.85 倍 |

TTFB の中央値は中央 2 件があればその平均。MISS の各ペアの比の中央値は 2.51 倍で、
10 倍以上は 24 組中 2 組。両経路で秒単位の遅延があり、外れ値を含めた MISS の p95
（nearest rank）は EmDash 3,034 ms、静的 4,085 ms。単一拠点・少数の計測であり、
長い待ち時間の改善や本番での 10 倍の高速化は確認できなかった。
