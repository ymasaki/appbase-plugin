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
| 403 | `forbidden` | そのアプリのオーナーでない、会社のメンバーでない、ブラウザからの要求 |
| 404 | `not_found` | アプリ ID がこのクラウドに登録されていない・まだ公開されていない |
| 409 | `publication_failed`・`upload_used`・`upload_mismatch` | 公開の検査で拒否（互換・検査・競合）、アップロードの使い回し・内容の不一致 |
| 410 | `expired`・`upload_expired` | 承認やアップロードの期限切れ |
| 413 / 415 | `too_large` / `json_required` | 本文が大きすぎる / JSON でない |
| 421 | なし | `www.<domain>` 以外のホスト |
| 428 | `pending` / `confirmation_required` | まだ承認されていない / 本番の確認（`confirm_production`）がない |
| 429 | `too_many_terminals`・`too_many_uploads` | 有効な端末（20）や未使用のアップロード（10）が多すぎる |
| 504 | なし | 29 秒で応答が打ち切られた。**結果は不明**。`GET /apps/{app}` で確かめる |

## ログイン（端末の承認）

1. 端末で 32 バイトの乱数 `secret` を作り、16 進の小文字 64 文字にする。`code = sha256(secret)`（16 進の小文字 64 文字）。
2. 利用者に `https://www.<domain>/deploy-login?code=<code>` を開いてもらう。画面には照合コード（`code` の先頭 8 文字を大文字にして `XXXX-XXXX`）が出るので、端末にも同じものを表示して見比べてもらう。
   利用者がログインして「承認する」を押すと、10 分間有効な承認ができる。**`secret` は端末の外に出さない。**
3. 端末は 3 秒ごとに `POST /token` を呼ぶ。

```
POST /token        {"secret": "<64 hex>"}
→ 200 {"token": "...", "expires_at": "2026-11-12T00:00:00.000Z", "user": "...", "tenant": "..."}
→ 428 {"error": {"code": "pending"}}       まだ承認されていない（待って再試行）
→ 410 {"error": {"code": "expired"}}       承認から 10 分を過ぎた（やり直す）
```

承認は 1 回だけ引き換えられる。トークンは画面やログに出さず、本人だけが読めるファイルに保存する。

```
DELETE /token      このトークンを取り消す（ログアウト）→ 204
GET /me            → {"user", "name", "tenant", "service", "expires_at"}
```

## アプリと状態

```
GET /apps
→ {"apps": [{"app": "expense", "owner": "you" | null, "environments": {...}, "urls": {...}}]}
```

自分がオーナーのアプリと、オーナーのいない登録済みアプリだけが並ぶ（オーナーのいないアプリは、最初に公開した人がオーナーになる）。

```
GET /apps/{app}    （オーナーだけ）
→ {"app", "environments": {"staging": {"state": "active" | "maintenance", "version", "build", "deployed_at", "operation"}, "prod": {...}},
   "unfinished_operations": [{"operation", "env", "action", "version"}],
   "history": [{"env", "version", "build", "at", "notes"}],
   "urls": {"staging", "prod", "console"}}
```

`state: maintenance` と `unfinished_operations` は、公開が途中で止まっていることを表す（下の「止まった公開」）。

## 検査

```
POST /check        {"spec": {"app.yaml": "<本文>", "entities/expense.yaml": "<本文>", "commands/submit.yaml": "<本文>"}}
→ 200 {"ok": true | false, "app": "expense", "errors": ["..."], "warnings": [...]}
```

`spec` のキーは `spec/` の中のパス（`app.yaml`、`entities/<名前>.yaml`、`commands/<名前>.yaml`。`.yml` も可）。何も保存しない。
本文が 64 KiB を超える場合は呼ばずに、公開のときの検査に任せる。

## 公開（ステージング）

1. 成果物を作る: `{"spec": {<上と同じ>}, "files": {"<ui/dist の中のパス>": "<base64>", ...}}` の JSON（UTF-8）。
   `files` に `index.html` が必要。1 ファイル 3 MiB、全体 16 MiB、1000 ファイルまで。シンボリックリンクは入れない。
2. 申告してアップロード先を受け取る（そのアプリのオーナーか、オーナーのいない登録済みアプリだけ）。

```
POST /uploads      {"app": "expense", "size": <バイト数>, "sha256": "<成果物の sha256、16 進の小文字>"}
→ 200 {"upload_id": "<uuid>", "method": "PUT", "url": "<署名付き URL>", "headers": {"content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"}, "expires_at"}
```

3. `url` に `PUT` する。`headers` をすべてそのまま付ける（署名に含まれている。値が違うと S3 が拒否する。中身が申告の SHA-256 と違っても拒否される）。10 分以内。
4. 公開する。

```
POST /apps/{app}/stage   {"upload_id": "<uuid>", "notes": "<利用者向けの変更の説明（任意）>"}
→ 200 {"published": true, "app", "env": "staging", "version", "operation", "warnings": [...], "urls": {...}}
```

- アップロードは、申告した本人・同じアプリで 1 回だけ使える。`spec/app.yaml` の `id` が `{app}` と違えば 400。
- 検査（AppSpec・画面のファイル・実データとの互換）で拒否されると 409。何も公開されず、前の版のまま。
- 最初の公開で、呼んだ人がそのアプリのオーナーになる。

## 本番と戻す

```
POST /apps/{app}/promote    {"confirm_production": true}            ステージングで動いているビルドを、そのまま本番へ
POST /apps/{app}/rollback   {"env": "staging" | "prod", "confirm_production": true}   一つ前の互換な版へ（データは戻らない）
```

本番を変える要求は、毎回 `confirm_production: true` がないと 428（前の要求の確認は引き継がない）。オーナーだけ。

## 止まった公開

応答が 504 になった、通信が切れたなど結果がわからないときは、**同じ要求を繰り返さず** `GET /apps/{app}` を見る。

- `unfinished_operations` が空で、版が期待どおり → 終わっている。
- `unfinished_operations` が空で、版が古いまま → 公開されていない。アップロードからやり直す（`stage` は同じアップロードを使えない）。
- `unfinished_operations` がある → 利用者に確かめて、次のどちらか。

```
POST /operations/{id}/resume   {"confirm_production": <その操作が本番なら true>}   同じ公開をやり直して完了させる
POST /operations/{id}/cancel   {"confirm_production": <その操作が本番なら true>}   前の版で再開する（初回の公開なら未公開に戻る）
```

`resume` は前の実行が残っていても安全に引き継ぐ（古い実行はもう確定できない）。引き継ぎを繰り返しすぎて `resume` が拒否されたときも、`cancel` はできる。

## してはいけないこと

- トークン・`secret` を画面・ログ・会話・ファイル（資格情報の保存先以外）に出す。
- 504 や通信の失敗のあとに、状態を見ずに `stage`・`promote`・`rollback` を繰り返す。
- 利用者に確かめずに `confirm_production: true` を送る。
