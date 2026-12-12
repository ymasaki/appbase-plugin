# AppBase 公開 API（v1）

AppBase のクラウドで、アプリを検査・ステージング・本番・戻すための API。`scripts/appbase.mjs` はこの API の呼び出し役。
自分でスクリプトを書く場合もこの仕様に従う。

- 基点: `https://www.<domain>/_deploy/v1`（`<domain>` は会社ごと。管理画面と同じホスト）
- 本文と応答は JSON（`Content-Type: application/json`）。本文は 64 KiB まで（成果物は S3 へ直接アップロードする）。
- 認証: `Authorization: Bearer <token>`（`POST /token` を除く）。トークンはブラウザで承認した端末にだけ発行される。7 日で切れる。
- **ブラウザからは呼べない**: `Origin` ヘッダーのある要求は 403。CORS もない。
- エラーは `{"error": {"code": "<code>", "message": "<日本語の説明>"}}`。

| 状態 | code の例 | 意味 |
|---|---|---|
| 400 | `invalid_request` | 本文や引数の形が違う |
| 401 | `unauthorized` | トークンがない・期限切れ・取り消し済み |
| 403 | `forbidden`・`insufficient_scope` | そのアプリのアプリオーナーでない、会社のメンバーでない、ブラウザからの要求、またはデータ操作に必要な範囲（`scope=deploy_data`）がない |
| 404 | `not_found`・`source_not_available` | アプリ ID がこのクラウドに登録されていない・まだ公開されていない・指定バージョンにオンラインソースが保存されていない |
| 409 | `publication_failed`・`upload_used`・`upload_mismatch`・`external_access_required`・`not_published`・`vulnerable_packages`・`app_moving`・`staging_changed` | 公開の検査で拒否（互換・検査・競合）、アップロードの使い回し・内容の不一致、外部の接続が許されていない（下の「外部アクセスの申請」）、外からの読み取りを申請した環境で動いているバージョンがない、既知の脆弱性がある依存パッケージ（下の「依存パッケージの脆弱性」）、アプリ移動中、確認後にステージングの世代が変わった |
| 422 | `invalid`・`packages_required`・`invalid_source`・`build_error`・`unsupported_toolchain`・`size_limit_exceeded`・`doc_required`・`generation_required`・`SECRET_TOKEN`・`PRIVATE_KEY`・`SECRET_FILE`・`INVALID_DOC_PATH`・`DOC_LIMIT`・`DOC_ENCODING`・`DOC_JSON_LIMIT` | 外からの読み取りの申請が spec と合わない（`details` に理由）、成果物に依存パッケージの一覧（`packages`）がない、ソース構成やクラウドビルドのエラー（`details` に理由・位置）、本番昇格時のドキュメント基準未達・世代未指定、ドキュメントの秘密情報やパス・サイズ・文字形式の不正 |
| 503 | `advisories_unavailable`・`sources_not_available`・`source_docs_not_available` | 脆弱性のデータベースに照合できなかった、オンラインソースビルドが未有効、またはアプリ文書の保存準備が未完了。何も公開していない |
| 410 | `expired`・`upload_expired`・`candidate_expired` | 承認・アップロード・ビルド候補（24 時間）の期限切れ |
| 413 / 415 | `too_large` / `json_required` | 本文が大きすぎる / JSON でない |
| 421 | なし | `www.<domain>` 以外のホスト |
| 428 | `pending` / `confirmation_required` | まだ承認されていない / 本番の確認（`confirm_production`）がない |
| 429 | `too_many_terminals`・`too_many_uploads`・`too_many_candidates` | 有効な端末（20）・未使用のアップロード（10）・有効期限（24 時間）内のビルド候補（20）が多すぎる |
| 504 | `build_timeout` / なし | クラウドビルドの時間切れ、または 29 秒で応答が打ち切られた（`stage` 等は**結果不明**のため `GET /apps/{app}` で確かめる） |

## ログイン（端末の承認）

1. 端末で 32 バイトの乱数 `secret` を作り、16 進の小文字 64 文字にする。`code = sha256(secret)`（16 進の小文字 64 文字）。
2. 利用者に `https://www.<domain>/deploy-login?code=<code>`（データ操作を含める場合は `&scope=deploy_data`）を開いてもらう。画面には照合コード（`code` の先頭 8 文字を大文字にして `XXXX-XXXX`）と要求している範囲が出るので、端末にも同じものを表示して見比べてもらう。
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

## 検査

```
POST /check        {"spec": {"app.yaml": "<本文>", "entities/expense.yaml": "<本文>", "commands/submit.yaml": "<本文>"},
                    "docs": {"app.md": "<Markdown（任意）>"},
                    "property_keys": ["<キー名（任意）>"],
                    "tests": {"<tests/ のファイル名>.yaml": "<本文（任意）>"}}
→ 200 {"ok": true | false, "app": "expense", "errors": ["..."], "warnings": [...],
        "doc_check": {"doc_count", "docs_sha256", "overview_excerpt", "floor": {...}, "warnings": [...], "hints": {...}},
        "rights": {"roles": [...], "findings": [{"level": "error" | "check", "text": "..."}]}, "rights_text": "..."}
```

`rights` は spec を読めたときだけ付く。役割ごとの見られる・作れる・変えられる範囲と、`findings`（`error`: このままでは働かない宣言、`check`: ほかの人の行まで開いている）。`findings` は `ok` を変えない。`doc_check` は送信ペイロードのみで評価され（秘密情報・サイズ上限超過時は `ok: false` かつ `errors` に追加）、稼働中の前世代との比較（`DOC_POSSIBLY_STALE`）は行わない。

`tests` を送ると、同じエンジンで短い時間だけ流して `"tests"` を返す（保存しない）: `{"state": "done", "engine_commit", "passed", "failed", "unknown", "report": {"format", "today", "ran_at", "files": [{"file", "result", "passed", "failed", "unknown"}], "failures": [{"file", "step", "check", "field", "expected_status", "actual_status"}], "unknown": [{"file", "step", "why"}]}}`、流せなければ `{"state": "not_run", "reason": "timeout" | "unavailable" | "too_large", "message"}`、受け付けられなければ `{"state": "invalid", "code", "message"}`（`errors` にも入る）。結果に応答の値・本文・文言は含まれない。

`spec` のキーは `spec/` の中のパス（`app.yaml`、`entities/<名前>.yaml`、`commands/<名前>.yaml`。`.yml` も可）。
帳票がある場合は `templates/` の YAML と Typst ファイル、`templates/assets/` の画像・PDF を含める。YAML と Typst は文字列、画像・PDF は base64 で送る。何も保存しない。
`appbase.mjs check` は JSON 本文が 60 KiB を超える場合、まず `tests` を省き（テストは `stage` のクラウドビルドの後に流れる）、それでも超えるなら `docs`/`property_keys` を省いた spec のみの検査に切り替え、spec 単体でも超える場合は公開時の検査に回す。

## 公開（ステージング）

### オンラインソースビルド（`appbase.json` がある標準アプリ）

1. ソース一式を作る: `{"format": 1 | 2 | 3, "toolchain": "v1", "spec": {<上と同じ>}, "ui_src": {"main.tsx": "<UTF-8>", ...}, "ui_public": {"index.html": "<base64>", ...}, "server": {"jobs/<id>.ts": "<UTF-8>", ...}, "docs": {"app.md": "<UTF-8>", ...}}` の JSON（UTF-8、`server` はジョブがあるとき、`docs` は非空のときのみ付け `format: 2`、空のときは省略し `format: 1`。`"tests": {"<名前>.yaml": "<UTF-8>", ...}` は `tests/` 直下の `*.yaml`（`_`・`.` で始まる名前を除く）があるときだけ付け、そのときは `format: 3`）。
   `tests` は 200 ファイル・合計 1 MiB まで。秘密トークンは不可。
   ソースファイルは 1 ファイル 512 KiB、合計 2 MiB、500 ファイルまで。`docs` は小文字 `.md` のみで最大 20 ファイル・1 ファイル 32 KiB・合計 128 KiB まで。隠しファイルや `node_modules`、秘密トークンは不可。
2. `POST /uploads` で署名付き URL を取得し、ソース JSON を `PUT` する（手順は下と同じ）。
3. クラウドでビルドして候補を作る（公開中の環境やアプリオーナーは変えない）。

```
POST /apps/{app}/builds   {"upload_id": "<uuid>"}
→ 200 {"candidate_id": "<uuid>", "build_id": "<64 hex>", "source_id": "<64 hex>", "toolchain": "v1", "warnings": [...], "doc_check": {...},
        "tests": {"state": "running" | "none" | "not_run", "reason": "unavailable"}}
```

`tests` があるソースは、ビルドとは別にクラウドでテストが流れる（落ちてもビルドとステージングは止めない）。結果は `GET /apps/{app}` の `tests`。同じソースを今のエンジンで流し直すには:

```
POST /apps/{app}/tests    {} （今のステージングのソース） | {"source_id": "<64 hex>"}
→ 202 {"state": "running", "source_id", "engine_commit"}
```

4. 候補をステージングへ公開する（24 時間有効、作成した本人のみ）。

```
POST /apps/{app}/stage    {"candidate_id": "<uuid>", "notes": "<利用者向けの変更の説明（任意）>"}
→ 200 {"published": true, "app", "env": "staging", "version", "operation", "warnings": [...], "doc_warnings": [...], "advisories": ["<注意の 1 行>", ...], "urls": {...}}
```

`docs/` のみを更新した場合も `stage` できる。spec に変更があるのに `docs/` のハッシュが前回と同じときは `DOC_POSSIBLY_STALE` の注意が付く。

### 公開済みソースの取得（アプリオーナー専用）

```
GET /apps/{app}/source?env=prod|staging[&version=<番号>]
→ 200 {"app", "env", "version", "generation", "build_id", "source_id", "toolchain", "url": "<5 分間有効な署名付き GET URL>", "expires_at"}
```

- 公開済みのバージョン（`prod` 既定）の gzip 圧縮ソースアーカイブを返す（`format: 1`、`docs` を含む `format: 2`、`tests` を含む `format: 3`）。展開後の SHA-256 が `source_id` と一致することを検証する。
- 未公開のビルド候補は返さない。アプリオーナー以外は 403。オンラインソース導入前のバージョンは 404 `source_not_available`。

### 旧形式（`appbase.json` がない既存作業コピー）

1. 成果物を作る: `{"spec": {<上と同じ>}, "files": {"<ui/dist の中のパス>": "<base64>", ...}}` の JSON（UTF-8）。
   `files` に `index.html` が必要。1 ファイル 3 MiB、全体 16 MiB、1000 ファイルまで。シンボリックリンクは入れない。
   `spec/app.yaml` に `jobs` があるときは `"jobs": {"<ジョブ ID>": "<束ねた ES モジュールの文字列>", ...}` も入れる（各ジョブの `code` を
   `ui/node_modules/.bin/esbuild --bundle --platform=node --format=esm --target=node22` で、`NODE_PATH=ui/node_modules` として束ねたもの。
   1 ジョブ 1 MiB まで、キーは spec のジョブ ID とちょうど同じ）。ジョブの実行環境がまだ入っていないセルでは、ジョブのあるアプリは `jobs_not_available` で断られる。
   `"packages": [{"name": "<npm のパッケージ名>", "version": "<版>"}, ...]` も必ず入れる。ビルドに取り込まれたパッケージ（画面は `ui/.build-meta.json`、ジョブは束ねたときの esbuild の metafile の `inputs` のうち `node_modules/` の中のもの）を、
   `ui/package-lock.json`（lockfileVersion 2 以上）の同じキーの名前（`name` があればそれ）と版で書く。`ui/.build-meta.json` がない・ビルドより古いときは、`packages` のうち `node_modules/` の下にあって `dev` でも `link` でもないもの全部。
   名前・版の順（バイト順）に並べ、重ねない。2000 件まで。ない成果物は `packages_required` で断られる。
2. 申告してアップロード先を受け取る（そのアプリのアプリオーナーか、アプリオーナーのいない登録済みアプリだけ）。

```
POST /uploads      {"app": "expense", "size": <バイト数>, "sha256": "<成果物の sha256、16 進の小文字>"}
→ 200 {"upload_id": "<uuid>", "method": "PUT", "url": "<署名付き URL>", "headers": {"content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"}, "expires_at"}
```

3. `url` に `PUT` する。`headers` をすべてそのまま付ける（署名に含まれている。値が違うと S3 が拒否する。中身が申告の SHA-256 と違っても拒否される）。10 分以内。
4. 公開する。

```
POST /apps/{app}/stage   {"upload_id": "<uuid>", "notes": "<利用者向けの変更の説明（任意）>"}
→ 200 {"published": true, "app", "env": "staging", "version", "operation", "warnings": [...], "advisories": ["<注意の 1 行>", ...], "urls": {...}}
```

- アップロードは、申告した本人・同じアプリで 1 回だけ使える。`spec/app.yaml` の `id` が `{app}` と違えば 400。
- 検査（AppSpec・画面のファイル・実データとの互換）で拒否されると 409。何も公開されず、前のバージョンのまま。
- アプリオーナーが未設定なら、アップロードを受け取った後、公開の検査より前に呼んだ人がアプリオーナーになる。

## 依存パッケージの脆弱性

`stage` と `promote` は、ビルドの `packages` を公開の脆弱性データベース OSV（<https://osv.dev>）と照合してから公開する。

- 悪意のあるパッケージ（OSV の `MAL-`）か、深刻度が Critical・High で修正版があるものを含むと、何も公開せずに 409 `vulnerable_packages`。`message` に 1 件 1 行（`<名前>@<版>: <ID>（<深刻度>、修正版 <版>）<URL>`。修正版はその版が入っている範囲を直した版で、さらに新しい版が別の脆弱性に当たることもある）、`details` に各件の `id`・`package`・`version`・`severity`・`fixed`。`ui` でそのパッケージを更新し、ビルドし直して公開する。
- それ以外（修正版のない High、Moderate・Low、深刻度不明）は公開し、応答の `advisories` に 1 件 1 行で返す。
- `promote` はステージングで動いているビルドを照合する。依存パッケージの一覧がない古いビルドは照合せずに公開し、`advisories` でそう伝える。
- `rollback` と止まった公開の `resume`・`cancel` は照合しない（前のバージョンに戻す道を塞がない）。
- 照合できなければ 503 `advisories_unavailable`（何も公開しない。結果は確定しているので、状態を確かめずにやり直してよい）。
- 公開中のビルドは毎日照合され、新しく Critical・High・悪意のあるものが見つかると、アプリオーナーにメールで知らせる（同じ脆弱性は同じ環境で 1 回）。

## 外部アクセスの申請

外部の API への接続（`connections`）は、会社のテナントの管理者が許した送り先にだけ送れる。方針（全面許可・申請なしで使える人・申請なしで使える送り先の URL パターン）のどれにも当たらない接続は、申請して承認されるまで公開できない。

```
POST /apps/{app}/external-access-requests   {"spec": {<検査と同じ>}}
→ 200 {"requests": [{"id", "connection", "state": "pending" | "approved" | ...}], "allowed": ["<申請の要らない接続の id>", ...]}
GET  /apps/{app}/external-access-requests
→ 200 {"requests": [...]}
```

- アプリオーナーだけ（アプリオーナーのいない登録済みアプリは、呼んだ人がアプリオーナーになってから申請する）。
- 承認は接続の定義（送り先・メソッド・役割・認証）に結びつく。定義を変えたら申請し直す。ステージングと本番で共通。
- テナントの管理者は、管理画面の組織ページ「外部アクセス」で承認・却下する。承認の後に `stage` し直す。
- `stage`・`promote`・`rollback`・止まった公開の `resume` は、許されていない接続があると 409 で断る。`cancel`（前のバージョンに戻す）は断らない。

```
409 {"error": {"code": "external_access_required", "message": "外部アクセスの申請が必要です（weather）。appbase.mjs request で申請してください",
               "details": [{"connection": "weather", "reason": "needs_request" | "requested" | "rejected" | "unavailable"}]}}
```

`unavailable` は、その環境ではまだ会社の方針を確かめられないこと（`message` は「この環境ではまだ外部アクセスの方針を確かめられません（weather）」）。申請しても通らないので、接続を外したバージョンを公開するか、環境が整うのを待つ（利用者に伝える）。接続のないバージョンは今までどおり公開できる。

公開の後にテナントの管理者が許可を取り消すと、そのアプリの環境は公開を停止する（アプリのホストは 503）。アプリオーナーは管理画面のアプリの「接続」タブで理由を見て、申請して承認されたら「再開」を押すか、接続を外したバージョンを公開する。

## 外からの読み取りの申請

アプリのデータを、スクリプトやほかのツールからメンバー本人のアクセストークンで読めるようにする（読むだけ）。AppSpec には書かない。何を外に出すかを、環境（ステージングか本番）ごとに申請する。手順は [deploy.md](deploy.md) の「データを外から読めるようにする」。

```
POST /apps/{app}/api-exposures
  {"env": "staging" | "prod", "description": "<何に使うか。500 字まで>",
   "summaries": [{"entity": "<エンティティ>", "summary": "<spec の集計の id>"}],
   "lists": [{"entity": "<エンティティ>", "fields": ["<項目>", ..., "created_at"]}]}
→ 200 {"id", "state": "pending",
       "description": {"env", "env_label", "heading", "description", "entries": [{"key", "kind", "entity", "text", "digest"}]}}
GET  /apps/{app}/api-exposures
→ 200 {"exposures": [{"id", "app", "env", "state", "request", "requested_by", "requested_at", "decided_by", "decided_at", "revoked_by", "revoked_at",
                      "description": {...}, "closed": ["<定義が変わって閉じた項目の key>"]}]}   新しい順
```

- アプリオーナーだけ（公開済みのアプリ）。その環境で**いま動いているビルド**の spec で検査する。動いているビルドがなければ 409 `not_published`。
- 検査（通らなければ 422 `invalid`。`details` に理由がすべて並ぶ）: エンティティと集計が spec にある。一覧の `fields` はその項目か `created_at`・`updated_at` で、`file` の項目は書けない。並べ替えられる項目（保存される項目・`created_at`・`updated_at`。計算項目は不可）を 1 つ以上入れる。同じエンティティの一覧は 1 つまで。集計と一覧は合わせて 20 まで、1 つ以上。`description` は 500 字まで、改行のほかの制御文字は不可。キーは上の 4 つだけ。
- `description.entries[].text` は AppBase が spec の名前から作る平易な説明（例「一覧『経費申請』: 件名、金額、作成日時」）。テナントの管理者はこれと `description` を読んで許可する。見られない行も数える集計には「本人が画面で開けない行も数えます」が付く。
- 状態は `pending`（許可待ち）・`approved`（許可済み）・`rejected`（却下）・`withdrawn`（取り下げ）・`revoked`（取り消し済み）。同じ環境に新しく申請すると、許可待ちの古い申請は取り下げになる。許可済みの申請は、新しい申請が許可されるまで有効（1 つの環境で有効な許可は 1 つ）。
- 許可・却下・取り消しは、テナントの管理者（外部アクセスを決められる人と同じ）が管理画面の組織ページ「外からの読み取り」で行う。
- 許可の後に、許可した項目が読む定義（エンティティの項目・権限・規則・集計・計算式と、それらがたどる先）を変えたバージョンを公開すると、その項目だけが閉じる（`closed` に出る。外から読むと 403）。もう一度申請して許可を受けると開く。戻して定義が元に戻れば開く。
- 申請・許可・トークンは環境ごと。本番に出しても写らない。本番には本番の申請を出す。

## 外からの読み取り（アプリのホストの `/api/ext/v1`）

申請が許可された環境のアプリのホストで、メンバーが管理画面の「アカウント設定」→「アクセストークン」で発行したトークンを使って読む。基点は `https://staging.<app-host>.<domain>/api/ext/v1`（ステージング）、`https://<app-host>.<domain>/api/ext/v1`（本番）。

```
GET  /api/ext/v1                                  このトークンで読めるものの一覧と、呼び方・形（JSON Schema）
POST /api/ext/v1/summaries/{entity}/{summary}     {"where": [{"field", "op", "value"}]}            → {"rows": [...]}
POST /api/ext/v1/lists/{entity}                   {"where": [...], "order": {"field", "dir": "asc" | "desc"}, "limit", "after"}
                                              → {"records": [{"id", <fields の項目>...}], "next": "<続き>" | null}
GET  /api/ext/v1/lists/{entity}/{id}              → {"id", <fields の項目>...}
```

- 認証は `Authorization: Bearer <アクセストークン>` だけ（クッキーは読まない）。トークンは「1 人・1 アプリ・1 環境」に結びつき、期限は最長 90 日（既定 30 日）、1 人 20 個まで。値は発行のときに 1 回だけ表示される。
- 読める範囲は「そのメンバーが画面で読める範囲」かつ「許可された申請に書いたもの」。役割や共有が変われば次の要求から従う。
- 一覧の `where`・`order`・続き位置に使えるのは `fields` の項目だけ。`order` を省けるのは `fields` に `created_at` があるときだけ。`limit` は既定 100、最大 500。続きは前の応答の `next` をそのまま `after` に渡す。演算子 `op` は `eq`・`ne`・`gt`・`gte`・`lt`・`lte`・`contains`・`in`（画面の SDK と同じ）。
- 集計の `where` はその集計のグループの項目だけ。行は集計のグループの項目と値だけを返す。
- `GET /api/ext/v1` は、閉じている項目を `closed` に分けて返す。どちらも、そのメンバーが読めるものだけ。`entries[]` に、一覧なら `filter_fields`・`order_fields`・`order_required`・`record`、集計なら `filter_fields`・`counts_all`・`row` が付く。一覧の `record` にはその人が読めない項目は載らず、`filter_fields`・`order_fields` にはその人がすべての行で読める項目（絞り込み・並べ替えに使えるもの）だけが載る。`datetime` の項目の値は日本時間の分まで（`2026-04-01T09:30`。RFC 3339 ではない）、`created_at`・`updated_at` は RFC 3339（UTC）。
- `Origin` ヘッダーのある要求は HTTP 403 で断られる（ブラウザのページからは呼べない。CORS もない）。断りの本文は決まっていない（クラウドでは空）ので、状態の 403 だけで判断する。POST の本文は JSON で 64 KiB まで。
- エラーは `{"error": "<code>", "message": "<日本語>", "details": [...]}`（公開 API と形が違う）。401 `unauthenticated`（トークンがない・違う・期限切れ・取り消し済み・ほかのアプリや環境のもの）、403 `forbidden`（許可のない環境、アプリを使えなくなった人）、403 `reapproval_required`（定義が変わって閉じた項目。`entry` に key）、404 `not_found`（申請にない項目）、400 `bad_request`（`fields` の外の項目での絞り込み・並べ替えなど）。
- 読み取りは、そのメンバーの外からの読み取りとして利用の記録に残る（返したデータは残らない）。トークンの最後に使った日時は「アクセストークン」の画面に出る。

## MCP（アプリのホストの `/api/mcp`）

外からの読み取りが許可された環境は、同じ内容を MCP のツールとしても出す（読むだけ）。URL は `https://staging.<app-host>.<domain>/api/mcp`（本番は `https://<app-host>.<domain>/api/mcp`）。認可は AppBase の OAuth（クライアント ID は URL 形式の文書、PKCE、戻り先は `https` だけ）で、読む人本人が同意の画面で許可する。AI がこの API を直接呼ぶことはない。利用者への案内は [deploy.md](deploy.md) の「AI のアプリ（MCP）からつなぐ」、拒否は [troubleshoot.md](troubleshoot.md) の「AI のアプリ（MCP）からつなぐとき」。

## 本番と戻す

```
POST /apps/{app}/promote    {"confirm_production": true, "expected_staging_generation": "<uuid（ゲート有効時のソース付き昇格は必須）>", "confirm_tests_removed": true（任意）}
POST /apps/{app}/rollback   {"env": "staging" | "prod", "confirm_production": true}   一つ前の互換なバージョンへ（データは戻らない）
```

- 本番を変える要求は、毎回 `confirm_production: true` がないと 428（前の要求の確認は引き継がない）。アプリオーナーだけ。
- ドキュメント本番昇格ゲートが有効なセルでソース付きビルドを昇格するときは、`GET /apps/{app}` で確認した `environments.staging.generation` を `expected_staging_generation` に渡す（未指定は 422 `generation_required`、確認後にステージングが変わっていれば 409 `staging_changed`）。`docs/app.md` が本番公開の最低基準を満たさない場合は 422 `doc_required`（`details.missing` に不足理由）を返す。レガシービルドと `rollback` は対象外。
- ステージングのソースに `tests/` があるときは、そのソースと今のエンジンで完了した結果だけを見る: 落ちたテストがあれば 422 `tests_failed`（`details` は値を含まない結果）、結果がない・実行中・エンジンが違えば 409 `tests_pending`、時間切れなどで不明なら 409 `tests_unknown`（どちらも `POST /apps/{app}/tests` で流し直す）。本番のソースにテストがありステージングのソースにないときは、`confirm_tests_removed: true` がなければ 409 `tests_removed`。テストのないアプリは対象外。

## データの一括エクスポートとステージング初期化

`scope=deploy_data` を付けて承認した端末トークン（`login --data`）だけが使え、通常の公開用トークンは 403 `insufficient_scope` で拒否される。アプリオーナーだけ。

```
GET  /apps/{app}/{env}/entities/{entity}/export?format=json|csv&after=<record_id>&limit=500
     JSON: → 200 {"entity", "has_states", "fields": [{"id", "name", "type"}], "records": [...], "next_after": "<id>" | null, "has_more": bool}
     CSV:  → 200 text/csv; charset=utf-8（UTF-8 BOM + CRLF、OWASP 数式先頭 ' 付与。ヘッダー x-has-more / x-next-after）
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
