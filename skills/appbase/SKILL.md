---
name: appbase
description: AppBase の業務アプリを作る、修正する、検証する、ステージングや本番へ公開する、戻す、外部からデータを読む、初期設定やログインを行うときに使う。React の画面と TypeScript のサーバー関数をひな形から作り、開発用 API で公開する。
---

# AppBase アプリの開発と公開

画面は React と TypeScript、業務処理は `server/index.ts` から公開する普通の TypeScript 関数で作る。入力や役割を確かめ、DB を操作するのはサーバー関数。画面は `client.call("関数名", 入力)` で依頼する。新しい会計ルールや承認条件は関数とテストに書く。

| 作業 | 触る場所 |
| --- | --- |
| 表示名、役割、外部接続、定期実行、Webhook の設定 | `app.json` |
| 画面、入力、初期表示の架空データ | `ui/src/`、`ui/public/`、`ui/src/preview.json` |
| 業務の判断、読み書き、外部通信 | `server/index.ts` と `server/` 内の共通関数 |
| 成功する例、禁止する例、失敗時の取り消し | `tests/*.js` |
| 利用者向けの目的、使い方、運用上の注意 | `docs/app.md` |

このスキルのフォルダ（この `SKILL.md` があるフォルダ）を `<skill>` と書く。会社の管理画面を開いているアドレス（例: `https://example.appbase.work`。会社によっては `https://www.<domain>` のこともある）を `<管理画面のURL>` と書く。コマンドはすべて次の形で呼ぶ:

```sh
node "<skill>/scripts/appbase.mjs" <コマンド> ...
```

公開はクラウドの公開 API（`<管理画面のURL>/_deploy/v1/`、仕様は [api.md](references/api.md)）を通る。
このスクリプトがその呼び出し役なので、API を直接呼ぶスクリプトを新しく書く必要はない（書く場合も api.md に従う）。

## 0. 最初に状態を確かめる

```sh
node --version                                   # 20 以上
node "<skill>/scripts/appbase.mjs" whoami          # ログイン済みか、どの会社のどのサービスか
node "<skill>/scripts/appbase.mjs" apps            # 使えるアプリ ID
```

| 結果 | 次にやること |
|---|---|
| `node` がない・20 未満 | [setup.md](references/setup.md) の「ツール」 |
| `ログインしていません` / `期限切れ` | **1. ログイン**。AppBase のアカウントがまだない人は [setup.md](references/setup.md) |
| `使えるアプリ ID はありません` | 運用者にアプリ ID の登録を依頼してもらう（[setup.md](references/setup.md) の 2） |
| アプリのフォルダ（`app.json` がある）がまだない | **2. 新しく作る** |
| `AppBase プラグインの新しいバージョン … があります`（標準エラー） | 利用者にそのまま伝え、表示された更新コマンドを実行するか確かめる。勝手に更新しない。古いままでも作業は続けられるが、仕様が変わっていることがある。更新したら起動し直してもらう |
| アプリのフォルダがある | **3. 作る・直す**、公開を頼まれたら **4. 公開する** |

## 1. ログイン（端末をブラウザで承認する）

トークンは利用者がブラウザで承認したときにだけ、この端末に発行される。**トークン・パスワード・鍵を利用者に聞かない。会話に貼ってもらわない。**

```sh
node "<skill>/scripts/appbase.mjs" login-start <管理画面のURL>            # 公開用トークン（承認用のアドレスと照合コードを表示する）
node "<skill>/scripts/appbase.mjs" login-start <管理画面のURL> --data     # データの一括エクスポート・ステージング初期化も使うとき
node "<skill>/scripts/appbase.mjs" login-wait                                  # 承認されるまで待つ（最大 10 分）
```

1. `login-start` が表示したアドレスと照合コードを、そのまま利用者に伝える。
   「このアドレスを開いて AppBase にログインし、照合コードが同じことを確かめて『承認する』を押してください」。
2. 続けて `login-wait` を実行する（最大 10 分待つので、コマンドの時間制限を 11 分以上にするか、裏で実行して終わりを待つ）。
3. `<管理画面のURL>` がわからなければ利用者に聞く（会社ごとに違う。ブラウザで管理画面を開いたときのアドレスの、パスより前をそのまま使う。例: `https://example.appbase.work`）。

- 資格情報は `~/.config/appbase/credentials.json`（本人だけが読める権限）に保存される。**このファイルを読んだり表示したりしない。**
- ログインは 90 日で切れる。端末を手放すときは `logout`。管理画面の「アカウント設定」→「端末のログイン」で一覧・取り消しができる。

## 2. 新しく作る

利用者と、使う人、作業、役割ごとの閲覧範囲、アプリ ID を確認する。すでに会話で決まった内容はそのまま使う。既存のアプリで手元に作業フォルダがない場合は、`pull` で新しいフォルダに取り出す。公開済みの内容を上書きしない。

```sh
node "<skill>/scripts/appbase.mjs" new <作業フォルダ> --id <アプリID> --name <表示名>
node "<skill>/scripts/appbase.mjs" pull <アプリID> <別の作業フォルダ> --env staging
```

ひな形は `app.json`・`appbase.json`、SDK、開発手順を含む。最初にアプリ内の `AGENTS.md` を読む。アプリ一覧で見分けやすい [アイコン](references/icon.md) を用意して `app.json` の `icon` に指定する。管理者が設定する秘密をファイルに含めない。

## 3. 作る・直す

1. [開発手順](references/develop.md) と [処理とテストの例](references/develop-example.md) を読んで、実行者と許可する操作を決める。保存済みの行と `ctx.user` から判定する。他人の行の ID、他人の名前、改ざんした登録内容を渡されるケースも考える。
2. 画面向けは `actions`、管理画面のトリガー向けは `triggers`、定期実行は `schedules`、署名付き受信は `webhooks` として関数を公開する。同じ判断を複数の入口で使う場合は一つの普通の関数にまとめる。実行中の JS エンジンは QuickJS。Node.js 固有の機能や直接のネットワーク、ファイル操作は使わない。
3. 関連する更新を `db.transaction` で一括確定する。外部への送信を一緒に予約する場合は `tx.deferFetch` を使う。即時の `fetch` はトランザクションの外で許可された接続先に限定する。詳細は作業フォルダの `reference/` を参照する。
4. `tests/*.js` に実際の呼び出しを書く。画面には入力中、待機中、空、失敗した場合の表示を用意する。`docs/app.md` の概要を実際の業務に合わせ、テンプレートのコメントを外す。権限、設定、外部へ送る情報と相手、エラー時の確認方法を伝える。
5. 次を実行し、型と画面、アプリのテスト結果を確認する。`test` と `dev` は手元で本物のサーバー関数と DB を動かす（ログイン不要。Apple シリコンの Mac だけ。[手元でテストして動かす](references/local.md)）。テストの省略やブラウザー未検出を合格としない。秘密や本物のデータをサンプルに入れない。

```sh
(cd <作業フォルダ>/ui && npm run check)
node "<skill>/scripts/appbase.mjs" test <作業フォルダ>     # tests/*.js を手元で実行する
node "<skill>/scripts/appbase.mjs" dev <作業フォルダ>      # 手元で動かして画面から試す（止めるまで続くので裏で動かす）
node "<skill>/scripts/appbase.mjs" check <作業フォルダ>
node "<skill>/scripts/appbase.mjs" verify-ui <作業フォルダ> --shots <確認用フォルダ>
```

## 4. 公開する（ステージング → 本番 → 戻す）

[deploy.md](references/deploy.md) の手順で行う。要点:

```sh
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "<利用者向けの変更の説明>"   # check の後に実行。ソースと docs/ を送信してクラウドでビルドし、ステージングへ公開
node "<skill>/scripts/appbase.mjs" pull <アプリID> <展開先フォルダ> [--env prod|staging]         # 公開済みの自分のアプリのソースと docs/ をクラウドから取得
node "<skill>/scripts/appbase.mjs" request <アプリのフォルダ>                                    # 外部の接続を会社に申請（stage が「外部アクセスの申請が必要です」で止まったとき）
node "<skill>/scripts/appbase.mjs" status <アプリID>                                            # 各環境のバージョン・世代、ドキュメント確認結果、テストの結果と本番に出せるか、止まっている操作
node "<skill>/scripts/appbase.mjs" rerun-tests <アプリID>                                       # ステージングのテストを今のエンジンで流し直す（結果待ち・不明のとき）
node "<skill>/scripts/appbase.mjs" promote <アプリID> --confirm-production --expected-generation <ステージング世代>   # 確認したステージング世代を本番へ（利用者に確かめてから）
node "<skill>/scripts/appbase.mjs" rollback <アプリID> --env prod --confirm-production          # 本番を一つ前のバージョンへ（データは戻らない）
```

- **`stage` 時は会話内容から変更内容を要約した `--notes` を必ず付ける。** `docs/` だけの更新もそのまま `stage` できる。
- 本番へ出す前は `status` でステージング世代（`staging.generation`）・ドキュメント確認（`passes_prod_floor`・概要・注意）を確かめて利用者に伝え、明確に承認されたらその世代を `--expected-generation` に付けて `promote` する（`422 doc_required` で止まったら不足項目を補完し `check` → `stage` → `status` をやり直す）。
- テストのあるアプリは、ステージングのテストが全部通るまで `promote` が止まる（`tests_failed`・結果待ちの `tests_pending`・時間切れなどの `tests_unknown`）。`status` で結果を見て、落ちたら上の手順で直し、結果待ちなら終わるのを待つか `rerun-tests` する。本番にあったテストをなくす変更は `tests_removed` で止まる。テストを外すことを利用者が明確に同意したときだけ `--confirm-tests-removed` を付ける。
- アプリオーナーのいないアプリでは、最初に `stage` または `request` でアプリを確保した人がアプリオーナーになる。以後はアプリオーナーだけが公開できる。
- **`--confirm-production` は、利用者が本番に出す・戻すことをこの会話で明確に頼んだときだけ付ける。** 推測で付けない。
- 公開の結果がわからなかった（時間切れ・通信の失敗）ときは、同じ `stage` を繰り返さない。スクリプトが状態を表示するので、
  止まっている操作があれば利用者に確かめて `resume <操作ID> --app <アプリID>` か `cancel <操作ID> --app <アプリID>` を選ぶ（本番の操作は `--confirm-production`）。


## 4b. 外から読めるようにする

`server/index.ts` で `reads` を公開し、利用メンバーごとに返せる項目と行だけを返す。対象環境に公開後、[申請と読み取り](references/deploy.md) に従って `expose` で管理者に申請する。承認済みの関数を外部 API や MCP から呼び出せる。サーバーの処理が変われば再確認が要る。

## 4c. テナント共通ナレッジベースを読み書きする

会社全体で共有する Markdown ナレッジベース（スペース・目次・最大 10 MiB の長大文書）を参照・更新するときは [knowledge.md](references/knowledge.md) に従い `appbase-kb.mjs` を使う。

```sh
node "<skill>/scripts/appbase-kb.mjs" spaces
node "<skill>/scripts/appbase-kb.mjs" tree <space>
node "<skill>/scripts/appbase-kb.mjs" read <space>/<path>
node "<skill>/scripts/appbase-kb.mjs" push <local-file.md> <space>/<path>
node "<skill>/scripts/appbase-kb.mjs" pull <space[/prefix]> <local-dir>
```

- 新しいアプリを作るときは、テナントのナレッジベースから業務ルール・用語定義・KPI 定義を参照するか利用者に確認し、会社の前提に沿った 処理と画面 を作れる。
- AI クライアント（MCP）からは `<サービスサイト URL>/knowledge-api/mcp`（読むだけ）でつなげる（管理者がナレッジ画面で MCP 連携を有効にしている場合）。

## 4d. データを一括エクスポート・ステージング初期化する

利用者が「データを一括エクスポートしたい」「ステージング環境のテストデータを初期化したい」と頼んだときは、`login --data`（`scope=deploy_data`）で承認した端末から実行する。データの一括インポート（CSV/JSON）は管理画面の「データ」タブ（またはローカル CLI）で行う。

```sh
node "<skill>/scripts/appbase.mjs" export <アプリID> --table <テーブル名> [--env staging|prod] [--format json|csv] [--out <パス>]
node "<skill>/scripts/appbase.mjs" reset-staging <アプリID> --confirm <アプリID> [--wait]
```

- `reset-staging` は **`staging` 環境専用**。本番（`prod`）のデータ初期化は API・CLI・画面すべてで拒否される。実行前に必ず利用者へステージングの全レコード消去を確かめてから `--confirm <アプリID>` を付ける。

## 5. 困ったとき

[troubleshoot.md](references/troubleshoot.md) を見る。アカウントや登録の準備は [setup.md](references/setup.md)。

## やってはいけないこと

- API キー・パスワード・トークン（外から読むためのアクセストークンも）を聞き出す、会話に貼ってもらう、コード・`app.json`・`docs/`・設定値・申請の JSON に書く、資格情報のファイルを読む・表示する。
- 公開前の検査（`check`）を飛ばしてステージングに出す。
- 利用者に確かめずに本番へ出す（promote）・戻す（rollback）・本番の操作を再開／取り消す。
- 失敗した公開を、状態を確かめずに同じコマンドで何度も繰り返す。
- 他人のアプリを公開しようとする、運用者の権限や AWS の認証情報を求める。
- `ui/vendor/appbase-sdk` やスクリプトを書き換えて制限を回避する。足りない機能は「AppBase にまだない」と伝える。
