# AppBase 公開 API（v1）

AppBase のクラウドで、アプリを検査・ステージング・本番・戻すための API。`scripts/appbase.mjs` はこの API の呼び出し役。
自分でスクリプトを書く場合もこの仕様に従う。

- 基点: `<管理画面のURL>/_deploy/v1`（`<domain>` は会社ごと。管理画面と同じホスト）
- 本文と応答は JSON（`Content-Type: application/json`）。本文は 64 KiB まで（成果物は S3 へ直接アップロードする）。
- 認証: `Authorization: Bearer <token>`（`POST /token` を除く）。トークンはブラウザで承認した端末にだけ発行される。90 日で切れる。
- **ブラウザからは呼べない**: `Origin` ヘッダーのある要求は 403。CORS もない。
- エラーは `{"error": {"code": "<code>", "message": "<日本語の説明>"}}`。

| 状態 | code の例 | 意味 |
|---|---|---|
| 400 | `invalid_request` | 本文や引数の形が違う |
| 401 | `unauthorized` | トークンがない・期限切れ・取り消し済み |
| 403 | `forbidden` | そのアプリのアプリオーナーでない、会社のメンバーでない、ブラウザからの要求、またはデータ操作に必要な範囲（`scope=deploy_data`）がない |
| 404 | `not_found`・`source_not_available` | アプリ ID がこのクラウドに登録されていない・まだ公開されていない・指定バージョンにオンラインソースが保存されていない |
| 409 | `publication_failed`・`upload_used`・`external_access_required` | 公開状態、アップロード、許可の不足を調べる |
| 422 | `invalid`・`invalid_source`・`build_error` | 設定、ソース、ビルドの問題 |
| 503 | `advisories_unavailable`・`sources_not_available`・`source_docs_not_available` | 脆弱性のデータベースに照合できなかった、オンラインソースビルドが未有効、またはアプリ文書の保存準備が未完了。何も公開していない |
| 410 | `expired`・`upload_expired`・`candidate_expired` | 承認・アップロード・ビルド候補（24 時間）の期限切れ |
| 413 / 415 | `too_large` / `json_required` | 本文が大きすぎる / JSON でない |
| 421 | なし | 管理画面のホスト以外 |
| 428 | `pending` / `confirmation_required` | まだ承認されていない / 本番の確認（`confirm_production`）がない |
| 429 | `too_many_terminals`・`too_many_uploads`・`too_many_candidates` | 有効な端末（20）・未使用のアップロード（10）・有効期限（24 時間）内のビルド候補（20）が多すぎる |
| 504 | `build_timeout` / なし | クラウドビルドの時間切れ、または 29 秒で応答が打ち切られた（`stage` 等は**結果不明**のため `GET /apps/{app}` で確かめる） |

## ログイン（端末の承認）

1. 端末で 32 バイトの乱数 `secret` を作り、16 進の小文字 64 文字にする。`code = sha256(secret)`（16 進の小文字 64 文字）。
2. 利用者に `<管理画面のURL>/deploy-login?code=<code>`（データ操作を含める場合は `&scope=deploy_data`）を開いてもらう。画面には照合コード（`code` の先頭 8 文字を大文字にして `XXXX-XXXX`）と要求している範囲が出るので、端末にも同じものを表示して見比べてもらう。
   利用者がログインして「承認する」を押すと、10 分間有効な承認ができる。**`secret` は端末の外に出さない。**
3. 端末は 3 秒ごとに `POST /token` を呼ぶ。

```
POST /token        {"secret": "<64 hex>"}
→ 200 {"token": "...", "expires_at": "2026-11-12T00:00:00.000Z", "user": "...", "tenant": "...", "scope"?: "deploy_data"}
→ 428 {"error": {"code": "pending"}}       まだ承認されていない（待って再試行）
→ 410 {"error": {"code": "expired"}}       承認から 10 分を過ぎた（やり直す）
```

承認は 1 回だけ引き換えられる。トークンは画面やログに出さず、本人だけが読めるファイルに保存する。

```
DELETE /token      このトークンを取り消す（ログアウト）→ 204
GET /me            → {"user", "name", "tenant", "service", "expires_at", "scope"?: "deploy_data"}
```

## アプリと状態

```
GET /apps
→ {"apps": [{"app": "expense", "owner": "you" | null, "environments": {...}, "urls": {...}}]}
```

大規模な登録では `GET /apps?page=1&prefix=<IDの先頭>&cursor=<前回のnext_cursor>` を使う。
本人所有または未所有のアプリだけを20件まで返し、`next_cursor` と `catalog_id` を添える。
検索・カーソルは任意。登録のバージョンが変わったら先頭から取得し直す。ページ指定なしの旧CLIは、
見える全件が20件以内なら従来形式、21件以上なら426 `client_upgrade_required` で更新を案内する。
一部を全件と偽って返さない。CLIは `apps --prefix <ID>`、`apps --after <cursor>`、
全ページを逐次出力する `apps --all` に対応する。

自分がアプリオーナーのアプリと、アプリオーナーのいない登録済みアプリだけが並ぶ。

```
GET /apps/{app}    （アプリオーナーだけ）
→ {"app", "environments": {"staging": {"state": "active" | "maintenance", "version", "build", "generation", "deployed_at", "operation"}, "prod": {...}},
   "doc_summary": {"staging_generation", "source_available", "passes_prod_floor", "has_template_marker", "has_overview_content", "overview_excerpt", "warnings"} | null,
   "tests": {"engine_commit", "staging": {"source_id", "has_tests", "state": "none" | "running" | "pending" | "done" | "unavailable", "result": "passed" | "failed" | "unknown" | null,
             "engine_commit", "ran_at", "passed", "failed", "unknown", "report": {<下のテストの結果>} | null} | null,
             "prod_has_tests", "promote": {"allowed", "code": null | "tests_failed" | "tests_pending" | "tests_unknown" | "tests_removed", "message"}},
   "unfinished_operations": [{"operation", "env", "action", "version"}],
   "history": [{"env", "version", "build", "at", "notes"}],
   "urls": {"staging", "prod", "console"}}
```

`state: maintenance` と `unfinished_operations` は、公開が途中で止まっていることを表す（下の「止まった公開」）。`doc_summary` は現在のステージング世代に対応するドキュメント状態（レガシービルドは `source_available: false`）。`tests` はステージングのソースのテストの結果（テストの数は `tests/` のファイル数）と、テストの条件で本番に出せるか。


## アプリの確認

`POST /check` に `app.json` の UTF-8 本文を文字列で `app` として送る。`docs` はファイル名から Markdown 本文への対応、`property_keys` は参照する設定のキー、`server` はビルド済み JavaScript（60 KiB 以内に収まるときに送る）。テストする場合は `tests` にファイル名から JS 本文への対応を入れる（`tests` を送るときは `server` が必須）。1 日の実行時間枠や残り時間が不足したときは `tests.state: "not_run"`（`reason`: `budget`・`timeout`・`unavailable`）が返り、設定の検査結果はそのまま返る。サーバーの入力検証や権限判定はアプリがテストを用意する。`check` でテストが省かれた場合は、公開候補のテスト結果を確かめる。

## ステージング

1. `POST /uploads` に `app`（ID）、`size`（バイト数）、`sha256`（アップロードするバイトのハッシュ）を渡す。指定された期限とヘッダーで URL にファイルを送る。認証トークンをこの URL に送らない。
2. ソースを預ける場合は `POST /apps/{app}/builds` に `upload_id` を送る。ソースは `app`（設定本文）、`server`（`index.ts` を含むファイルの本文）、`ui_src`、`ui_public`、`toolchain`、`format` を含む JSON。ソースのみなら `format` は 1、説明付きは 2、テスト付きは 3。`docs` と `tests` はファイル名と本文の対応を入れる。ステージングの前にビルドが成功していることを確かめる。
3. `POST /apps/{app}/stage` にビルド結果の `candidate_id`、変更点をまとめた `notes` を送る。ビルド済みの成果物を直接アップロードした場合は `upload_id` を使う。その場合、アップロードする JSON の `app` は設定本文、`server` は JS 本文、`files` は画面のファイル名と Base64 データの対応。依存パッケージの情報は `packages` に含める。サーバーコードを `files` に入れない。
4. `GET /apps/{app}` で公開状態とアプリのテスト結果を確認する。テストをやり直すときは `POST /apps/{app}/tests` に `{}` または `source_id` を指定する。`GET /apps/{app}/source?env=staging` はソースをダウンロードするための情報を返す。受け取ったソースのハッシュを検証してから展開する。

## 依存パッケージの脆弱性

`stage` と `promote` は、ビルドの `packages` を公開の脆弱性データベース OSV（<https://osv.dev>）と照合してから公開する。

- 悪意のあるパッケージ（OSV の `MAL-`）か、深刻度が Critical・High で修正版があるものを含むと、何も公開せずに 409 `vulnerable_packages`。`message` に 1 件 1 行（`<名前>@<版>: <ID>（<深刻度>、修正版 <版>）<URL>`。修正版はその版が入っている範囲を直した版で、さらに新しい版が別の脆弱性に当たることもある）、`details` に各件の `id`・`package`・`version`・`severity`・`fixed`。`ui` でそのパッケージを更新し、ビルドし直して公開する。
- それ以外（修正版のない High、Moderate・Low、深刻度不明）は公開し、応答の `advisories` に 1 件 1 行で返す。
- `promote` はステージングで動いているビルドを照合する。依存パッケージの一覧がない古いビルドは照合せずに公開し、`advisories` でそう伝える。
- `rollback` と止まった公開の `resume`・`cancel` は照合しない（前のバージョンに戻す道を塞がない）。
- 照合できなければ 503 `advisories_unavailable`（何も公開しない。結果は確定しているので、状態を確かめずにやり直してよい）。
- 公開中のビルドは毎日照合され、新しく Critical・High・悪意のあるものが見つかると、アプリオーナーにメールで知らせる（同じ脆弱性は同じ環境で 1 回）。


## 外部との接続

外部へ接続する場合は `POST /apps/{app}/external-access-requests` に `app`（設定本文）を送る。認証情報そのものは管理画面で登録する。

外部から読み取る場合は `POST /apps/{app}/api-exposures` に `env`、`description`、`reads` を指定する。`reads` は関数名 `function` と利用目的 `description` を持つオブジェクトの配列。`GET /apps/{app}/api-exposures` で申請状態を見る。[申請例](deploy.md) も参照する。

アプリの環境のホストでは利用者別の外部アクセス用トークンを使う。`GET /api/ext/v1` は利用できる `entries` と再確認を要する `closed` を返す。`POST /api/ext/v1/reads/{name}` に入力を JSON で送り、関数の戻り値を受け取る。`/api/mcp` のツールも同じ承認とアクセス範囲で実行される。ブラウザーのセッションや開発用トークンを流用しない。

## 本番と戻す

```
POST /apps/{app}/promote    {"confirm_production": true, "expected_staging_generation": "<uuid（ゲート有効時のソース付き昇格は必須）>", "confirm_tests_removed": true（任意）}
POST /apps/{app}/rollback   {"env": "staging" | "prod", "confirm_production": true}   一つ前のバージョンへ（データは戻らない）
```

- 本番を変える要求は、毎回 `confirm_production: true` がないと 428（前の要求の確認は引き継がない）。アプリオーナーだけ。
- ドキュメント本番昇格ゲートが有効なセルでソース付きビルドを昇格するときは、`GET /apps/{app}` で確認した `environments.staging.generation` を `expected_staging_generation` に渡す（未指定は 422 `generation_required`、確認後にステージングが変わっていれば 409 `staging_changed`）。`docs/app.md` が本番公開の最低基準を満たさない場合は 422 `doc_required`（`details.missing` に不足理由）を返す。レガシービルドと `rollback` は対象外。
- ステージングのソースに `tests/` があるときは、そのソースと今のエンジンで完了した結果だけを見る: 落ちたテストがあれば 422 `tests_failed`（`details` は値を含まない結果）、結果がない・実行中・エンジンが違えば 409 `tests_pending`、時間切れなどで不明なら 409 `tests_unknown`（どちらも `POST /apps/{app}/tests` で流し直す）。本番のソースにテストがありステージングのソースにないときは、`confirm_tests_removed: true` がなければ 409 `tests_removed`。テストのないアプリは対象外。

## データの一括エクスポートとステージング初期化

`scope=deploy_data` を付けて承認した端末トークン（`login --data`）だけが使え、通常の公開用トークンは 403 `forbidden` で拒否される。アプリオーナーだけ。

```

GET  /apps/{app}/{env}/tables/{table}/export?format=json|csv&after=<record_id>&limit=500
     JSON は records、has_more などを返す。CSV のデータ列は JSON。
GET  /apps/{app}/staging/reset
     → 200 {"available", "mode", "state": "idle"|"requested"|"stopping"|"purging"|"restoring"|"done"|"failed", "stage", "seq", "reset_id", "requested_at", "finished_at", "failed_reason", "deleted"}
POST /apps/{app}/staging/reset   {"confirm": "<app>", "request_id": "<uuid>", "expected_seq": <int>}
     → 200 GET と同じ形式（受け付け時 requested / 処理中・完了後の状態）
```

- `export` は主キー順（`record_id ASC`）のキーセットページング。1 ページは最大 500 件かつ約 1.5 MiB（応答上限未満）に収める。
- `/apps/{app}/{env}/reset` の `{env}` が `staging` 以外のとき（`prod` など）は、トークンの範囲によらず常に 403 `forbidden` で拒否される。
- `confirm` は対象アプリ ID と一致しなければ拒否される。処理中は対象ステージング環境の書き込みを止め、完了後に権限を復元して `WriteBudget` 残高を精算する。データの一括インポート（CSV/JSON）は管理画面の「データ」タブで行う。

## 止まった公開

応答が 504 になった、通信が切れたなど結果がわからないときは、**同じ要求を繰り返さず** `GET /apps/{app}` を見る。

- `unfinished_operations` が空で、バージョンが期待どおり → 終わっている。
- `unfinished_operations` が空で、バージョンが古いまま → 公開されていない。アップロードからやり直す（`stage` は同じアップロードを使えない）。
- `unfinished_operations` がある → 利用者に確かめて、次のどちらか。

```
POST /operations/{id}/resume   {"confirm_production": <その操作が本番なら true>}   同じ公開をやり直して完了させる
POST /operations/{id}/cancel   {"confirm_production": <その操作が本番なら true>}   前のバージョンで再開する（初回の公開なら未公開に戻る）
```

`resume` は前の実行が残っていても安全に引き継ぐ（古い実行はもう確定できない）。引き継ぎを繰り返しすぎて `resume` が拒否されたときも、`cancel` はできる。

## してはいけないこと

- トークン・`secret` を画面・ログ・会話・ファイル（資格情報の保存先以外）に出す。
- 504 や通信の失敗のあとに、状態を見ずに `stage`・`promote`・`rollback` を繰り返す。
- 利用者に確かめずに `confirm_production: true` を送る。
