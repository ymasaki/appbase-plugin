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
| 403 | `app_creation_request_required`・`app_creation_denied` | 新しいアプリの作成に承認が要る・禁止されている（下の「新しいアプリ」） |
| 403 | `forbidden` | そのアプリのアプリオーナーでない、会社のメンバーでない、ブラウザからの要求、またはデータ操作に必要な範囲（`scope=deploy_data`・`scope=staging_data`・`scope=staging_data_files`）がない |
| 403 | `production_not_allowed` | この端末のログインに本番の操作が許可されていない（下の「ログイン」の「本番の操作」） |
| 404 | `not_found`・`source_not_available` | アプリ ID がこのクラウドにない・まだ公開されていない・指定バージョンにオンラインソースが保存されていない |
| 409 | `app_id_taken` | そのアプリ ID は、ほかの人のアプリで使われている |
| 409 | `publication_failed`・`upload_used`・`external_access_required` | 公開状態、アップロード、許可の不足を調べる |
| 422 | `invalid`・`invalid_source`・`build_error` | 設定、ソース、ビルドの問題 |
| 503 | `advisories_unavailable`・`sources_not_available`・`source_docs_not_available` | 脆弱性のデータベースに照合できなかった、オンラインソースビルドが未有効、またはアプリ文書の保存準備が未完了。何も公開していない |
| 410 | `expired`・`upload_expired`・`candidate_expired` | 承認・アップロード・ビルド候補（24 時間）の期限切れ |
| 413 / 415 | `too_large` / `json_required` | 本文が大きすぎる / JSON でない |
| 421 | なし | 管理画面のホスト以外。会社の管理画面のアドレスが変わった後に、前のアドレスを使ったときも返る |
| 428 | `pending` / `confirmation_required` | まだ承認されていない・承認と組になる `proof` がない／違う / 本番の確認（`confirm_production`）がない |
| 429 | `too_many_terminals`・`too_many_uploads`・`too_many_candidates` | 有効な端末（20）・未使用のアップロード（10）・有効期限（24 時間）内のビルド候補（20）が多すぎる |
| 504 | `build_timeout` / なし | クラウドビルドの時間切れ、または 29 秒で応答が打ち切られた（`stage` 等は**結果不明**のため `GET /apps/{app}` で確かめる） |

## ログイン（端末の承認）

1. 端末で 32 バイトの乱数 `secret` を作り、16 進の小文字 64 文字にする。`code = sha256(secret)`（16 進の小文字 64 文字）。
2. 端末は自分のパソコンの `127.0.0.1` の空きポート（1024 以上）で HTTP の待ち受けを始める。
3. 利用者に `<管理画面のURL>/deploy-login?code=<code>&port=<待ち受けのポート>` を、**端末と同じパソコンのブラウザ**で開いてもらう（データ操作を含める場合は `&scope=deploy_data`、ステージングのデータだけなら `&scope=staging_data`、ステージングのファイルも含める場合は `&scope=staging_data_files` を足す）。画面には照合コード（`code` の先頭 8 文字を大文字にして `XXXX-XXXX`）と要求している範囲が出るので、端末にも同じものを表示して見比べてもらう。
   利用者がログインして「承認する」を押すと、10 分間有効な承認ができ、ブラウザは `http://127.0.0.1:<port>/?proof=<64 hex>` へ移動する。`proof` は承認ごとに 1 回だけ作られる値で、端末はこの待ち受けで受け取る。**`secret` は端末の外に出さない。**
4. 端末は `proof` を受け取ったら `POST /token` に `secret` と `proof` を送る。

ブラウザが別のパソコンにある・ブラウザのない環境では、待ち受けずに `&port=…` の代わりに `&remote=1` を付けたアドレスを開いてもらい、3 秒ごとに `secret` だけで `POST /token` を呼ぶ（`appbase.mjs login --remote`）。このログインは下の「本番の操作」が未許可で始まる（クラウドの更新の途中だけは `production` が `true` で返り、本番にも届く）。`port` と `remote=1` のどちらもない・両方ある・ポートが 1024 未満などのアドレスは、画面も承認の要求（400）も止まり、`remote=1` の方式としては扱われない。

```
POST /token        {"secret": "<64 hex>", "proof"?: "<64 hex>"}
→ 200 {"token": "...", "expires_at": "2026-11-12T00:00:00.000Z", "user": "...", "tenant": "...", "production": true | false, "scope"?: "deploy_data" | "staging_data" | "staging_data_files"}
→ 428 {"error": {"code": "pending"}}       まだ承認されていない。`port` 付きで承認されたのに `proof` がない・違うときも同じ（承認は残る。待って再試行）
→ 410 {"error": {"code": "expired"}}       承認から 10 分を過ぎた（やり直す）
```

承認は 1 回だけ引き換えられる。トークンは画面やログに出さず、本人だけが読めるファイルに保存する。

```
DELETE /token      このトークンを取り消す（ログアウト）→ 204
GET /me            → {"user", "name", "tenant", "service", "login_id", "production": true | false, "prod_app": string|null, "expires_at", "scope"?: "deploy_data" | "staging_data" | "staging_data_files"}
```

**本番の操作**: `production` が `false` のログイン（`remote=1` で承認したもの）は、本番への公開（`promote`）、本番を戻す（`rollback` の `env=prod`）、本番の操作の `resume`・`cancel`、`prod` の `export`（本番データ操作 `prod_app` を許可したアプリを除く）、`prod` の `logs` が 403 `production_not_allowed` になる。ステージングの操作は変わらない。本人が管理画面の左下の自分の名前から「アカウント」→「端末のログイン」で、`login_id` の行のメニュー「本番の操作を許可する」を選ぶと `true` になり、同じメニューで取り消せる。許可はそのログインの期限か取り消しまで続く。`port` 付きで承認したログインは最初から `true`。

## アプリと状態

```
GET /apps
→ {"apps": [{"app": "expense", "owner": "you" | null, "environments": {...}, "urls": {...}}], "creation"?: "allowed" | "request" | "denied"}
```

`creation` は、本人が新しいアプリを作れるか（自由に作れる・申請が要る・作れない）。

大規模な登録では `GET /apps?page=1&prefix=<IDの先頭>&cursor=<前回のnext_cursor>` を使う。
本人所有または未所有のアプリだけを20件まで返し、`next_cursor` と `catalog_id` を添える。
検索・カーソルは任意。登録のバージョンが変わったら先頭から取得し直す。ページ指定なしの旧CLIは、
見える全件が20件以内なら従来形式、21件以上なら426 `client_upgrade_required` で更新を案内する。
一部を全件と偽って返さない。CLIは `apps --prefix <ID>`、`apps --after <cursor>`、
全ページを逐次出力する `apps --all` に対応する。

自分がアプリオーナーのアプリと、アプリオーナーのいない登録済みアプリだけが並ぶ。

### 新しいアプリ

会社のメンバーは、空いているアプリ ID で `POST /uploads`・`POST /apps/{app}/stage` を呼べる。公開が始まるときに、その ID が本人のアプリとして登録される。会社が申請制にしているときは、先に申請する。

```
POST /apps/{app}/creation-request   {"purpose": "<何のアプリか。1000 文字まで>"}
→ 200 {"id", "app", "state": "pending"}     同じ人の同じ ID の申請待ちは1件で、送り直すと説明が新しくなる
GET /apps/{app}/creation-request
→ 200 {"app", "creation": "allowed" | "request" | "denied", "request": {"id", "state": "pending" | "approved" | "rejected", "purpose", "requested_at", "decided_at", "reason", ...} | null}
```

申請が要らない・すでに自分のアプリのときの `POST` は 409 `app_creation_not_needed`。`POST /check` は、本人が今その ID で公開できないとき `publish_refusal` に理由を返す。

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
2. ソースを預ける場合は `POST /apps/{app}/builds` に `upload_id` を送る。ソースは `format`（4）、`toolchain`（`v1`）、`app`（設定本文）、`server`（`index.ts` を含むファイルの本文）、`ui`（画面の元ソース。`ui/` からのパスと Base64）、`ui_dist`（ビルドした画面。`ui/dist/` からのパスと Base64）を含む JSON。`ui` に `node_modules`・`dist`・`vendor/appbase-sdk`・`.` で始まる名前は入れない。`ui` に `package.json` があれば `package-lock.json` も要る。サーバーがこれを読み、開発用も含む全パッケージを照合する。説明とテストがあれば `docs` と `tests` にファイル名と本文の対応を入れる。クラウドでビルドするのは `server` だけ。ステージングの前にビルドが成功していることを確かめる。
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

- 本番を変える要求は、毎回 `confirm_production: true` がないと 428（前の要求の確認は引き継がない）。アプリオーナーだけ。本番の操作が未許可のログインは 403 `production_not_allowed`（「ログイン」の「本番の操作」）。
- ドキュメント本番昇格ゲートが有効なセルでソース付きビルドを昇格するときは、`GET /apps/{app}` で確認した `environments.staging.generation` を `expected_staging_generation` に渡す（未指定は 422 `generation_required`、確認後にステージングが変わっていれば 409 `staging_changed`）。`docs/app.md` が本番公開の最低基準を満たさない場合は 422 `doc_required`（`details.missing` に不足理由）を返す。レガシービルドと `rollback` は対象外。
- ステージングのソースに `tests/` があるときは、そのソースと今のエンジンで完了した結果だけを見る: 落ちたテストがあれば 422 `tests_failed`（`details` は値を含まない結果）、結果がない・実行中・エンジンが違えば 409 `tests_pending`、時間切れなどで不明なら 409 `tests_unknown`（どちらも `POST /apps/{app}/tests` で流し直す）。本番のソースにテストがありステージングのソースにないときは、`confirm_tests_removed: true` がなければ 409 `tests_removed`。テストのないアプリは対象外。

## データの一括エクスポートとステージング初期化

`scope=deploy_data` を付けて承認した端末トークン（`login --data`）が使える。`scope=staging_data`（`login --staging-data`）と `staging_data_files` では `staging` の書き出しと初期化だけができ、`prod` の書き出しは 403。通常の公開用トークンは 403 `forbidden` で拒否される。例外として本番データ操作を許可した端末では、承認時の範囲にかかわらず対象アプリの `prod` の書き出しも可能。それ以外の `prod` の書き出しと `prod` の `logs` は、本番の操作が未許可のログインでは 403 `production_not_allowed`。アプリオーナーだけ。

```

GET  /apps/{app}/{env}/tables/{table}/export?format=json|csv&after=<record_id>&limit=500
     JSON は records、has_more などを返す。CSV のデータ列は JSON。
GET  /apps/{app}/staging/reset
     → 200 {"available", "mode", "state": "idle"|"requested"|"stopping"|"purging"|"restoring"|"done"|"failed", "stage", "seq", "reset_id", "requested_at", "finished_at", "failed_reason", "deleted"}
POST /apps/{app}/staging/reset   {"confirm": "<app>", "request_id": "<uuid>", "expected_seq": <int>}
     → 200 GET と同じ形式（受け付け時 requested / 処理中・完了後の状態）
```

```
GET  /apps/{app}/{env}/logs?since=<時刻>&until=<時刻>&level=warn|error&q=<文字>&limit=100&after=<next>
     → 200 {"entries": [{"id", "at", "entry", "function", "build", "ms", "error"?: {"code", "message"}, "lines": [["info", "…"]], "dropped"}], "next", "today"?: {"used_bytes", "limit_bytes", "app_used_bytes", "app_limit_bytes"}}
```

- `logs` は新しい順。`next` があれば `after` に渡して続きを読む（`entries` が空でも `next` があることがある）。時刻は RFC 3339、既定は直近1日、`limit` は 1〜1000。`today` は今日の量と上限で、会社全体と、このアプリのこの環境（`app_`。使用量は概算）。どちらかに達すると0時（日本時間）まで残らない。会社の当日の測定値がないときは `today.used_bytes` が `null`。ログが有効でないセルは 503 `logs_not_available`。
- `export` は主キー順（`record_id ASC`）のキーセットページング。1 ページは最大 500 件かつ約 1.5 MiB（応答上限未満）に収める。
- `/apps/{app}/{env}/reset` の `{env}` が `staging` 以外のとき（`prod` など）は、トークンの範囲によらず常に 403 `forbidden` で拒否される。
- `confirm` は対象アプリ ID と一致しなければ拒否される。処理中は対象ステージング環境の書き込みを止め、完了後に権限を復元して `WriteBudget` 残高を精算する。データの一括インポート（CSV/JSON）は管理画面の「データ」タブで行う。

## 行の変更

管理画面のホストの `/data-api/v1/apps/{app}/{env}` が行の変更とファイル操作の共通の起点。アプリオーナー限定で、環境はパスに1度だけ指定する。

- `staging` の行変更には `scope=staging_data` または `staging_data_files` が必要。
- `prod` は本人が管理画面でそのログインとアプリに許可した場合のみ。既存の `GET /_deploy/v1/me` の `login_id` と `prod_app` で確認できる。許可があると同じアプリの本番の書き出しもできる。既存の `deploy_data` での書き出しは変わらない。

```
POST <管理画面のURL>/data-api/v1/apps/{app}/{env}/tables/{table}/changes
     {"dry_run"?: true, "changes": [
       {"op": "create", "id"?: "<行の ID>", "data": {...}},
       {"op": "update", "id": "<行の ID>", "revision"?: <今のバージョン>, "data": {"変える項目": ...}},
       {"op": "delete", "id": "<行の ID>", "revision"?: <今のバージョン>}]}
     → 200 {"dry_run", "count", "ids": [変更した行の ID（要求の順）], "request_id": "<管理画面で戻すときの ID>"}
```

- 1 要求は 50 件・64 KiB まで。全部が成功するか、どれも変わらないか。拒否された変更は `error.details.index`（0 始まり）でわかる。
- `update` は渡した項目だけを上書きする。`revision` を付けると、その後に変わった行は 409 で断る。
- 管理画面から戻せなくなる変更は断る。今の値が検索の定義（`indexes`）に合わない行は 409 `not_restorable`（アプリの画面か関数で直す）、復元時の差分の見積もりが合計 2 MiB を超える要求は 400（同じ行の修正をまとめるか、件数を分ける）。
- `dry_run` は同じ検査をして、何も残さない。
- 結果が不明なとき（通信の失敗、壊れた応答、5xx、拒否を判別できない 409、`commit_unknown`）は送り直さず、案内された `export` コマンドで ID を照合する。編集先と同じサイトを確認するため、`--site` は省かない。`create` の `id` を省くと、コマンドを実行するたびに別の ID が付く。
- `edit-staging` と `edit-prod` のファイルは `changes` の配列。50 件を超えると分けて送り、途中で断られたら反映済みの範囲を表示する。
- 409 `staging_not_active` は、ステージングが未公開か、公開・初期化の途中。本番の未公開・切り替え中は 409 `production_not_active`。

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

## ファイル

`/data-api/v1/apps/{app}/{env}` からの相対パス。ステージングには `staging_data_files`、本番には上記の個別の許可が必要。アプリの `downloads.file` を通さず保存済みファイルを扱う。署名付き URL は秘密として扱い、転送には端末のトークンを付けない。許可を解除しても発行済みの URL は期限まで有効。

| 操作と JSON 本文 | 成功時の応答 |
|---|---|
| `GET /files?after={id}` | `files` は ID 順に最大 100 件。最初は after を省略。続きがあれば `next_after`、最後は null |
| `GET /files/{id}` | 一覧と同じ情報（id, name, type, size, sha256, created_at）と GET 用の `url`（60 秒） |
| `POST /files` に `{"name","type","size","sha256"}` | 新しい `id` と `upload`（method, url, headers）。5 分以内に指定のヘッダーで PUT。1 バイトから 25 MiB まで |
| `POST /files/{id}/complete` に `{}` | 同じ端末で転送した内容の検証後に保存し、`id` を返す。結果が不明なら再追加せず一覧で ID を確認する |
