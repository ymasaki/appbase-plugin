---
name: appbase
description: AppBase のアプリを作りたい・直したい・画面やデータを足したい・ステージングに出したい・本番に出したい・元に戻したい・公開したい・デプロイしたい・AppBase のクラウドに載せたい・アプリのデータをスクリプトや表計算から読みたい、と言われたとき、または AppSpec（spec/app.yaml・entities・commands）、@appbase/sdk、AppBase へのログインや初期セットアップが話題に上がったときに呼ぶ。AppBase 仕様のアプリをひな形から作り、クラウドの公開 API で検査・ステージング・本番・戻すまで行う。手元にエンジンや Mac アプリは要らない。
---

# AppBase アプリの開発と公開

AppBase のアプリは **宣言（AppSpec）＋ React の画面**（必要に応じて定期ジョブ `server/jobs/*.ts`）でできている。Web リクエストを受けるサーバーコード・SQL・独自 API は書けない。
データの保存、権限、状態の変更、ログイン、ステージングと本番の分離は AppBase のクラウドが受け持つ。

| 部品 | 中身 |
|---|---|
| `spec/app.yaml` | アプリ ID・表示名・役割（roles）・接続・Webhook・画面・定期実行（triggers / jobs） |
| `spec/entities/<id>.yaml` | データの型 1 つ（項目・状態・権限）。1 ファイル 1 つ |
| `spec/commands/<id>.yaml` | 業務操作 1 つ（申請・承認など。状態を変える唯一の方法）。1 ファイル 1 つ |
| `spec/templates/<id>.yaml` | サーバーで作る帳票（PDF / CSV）の宣言と、隣に置くデザイン（`.typ`）・画像（`assets/`）。使うときだけ |
| `server/jobs/<id>.ts` | 予定に従って動く定期ジョブ（TypeScript）。`spec/app.yaml` の `jobs` で宣言。使うときだけ |
| `ui/src/`、`ui/public/` | React + TypeScript の画面。通信は `@appbase/sdk` だけ |
| `docs/app.md`（＋任意 `docs/*.md`） | アプリの目的・業務の流れ・制約・運用メモ（管理画面「仕様」タブと各タブメモに表示） |
| `tests/*.yaml` | 守るべき振る舞い（境目・権限・状態の流れ）のテスト。1 ファイル 1 シナリオ。AI が書く |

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
| `ログインしていません` / `期限切れ` | **§1 ログイン**。AppBase のアカウントがまだない人は [setup.md](references/setup.md) |
| `使えるアプリ ID はありません` | 運用者にアプリ ID の登録を依頼してもらう（[setup.md](references/setup.md) の 3） |
| アプリのフォルダ（`spec/app.yaml` がある）がまだない | **§2 新しく作る** |
| `AppBase プラグインの新しいバージョン … があります`（標準エラー） | 利用者にそのまま伝え、表示された更新コマンドを実行するか確かめる。勝手に更新しない。古いままでも作業は続けられるが、仕様が変わっていることがある。更新したら起動し直してもらう |
| アプリのフォルダがある | **§3 作る・直す**、公開を頼まれたら **§4** |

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
- ログインは 7 日で切れる。端末を手放すときは `logout`。管理画面の「アカウント設定」→「端末のログイン」で一覧・取り消しができる。

## 2. 新しく作る

作り始める前に、利用者へ次を短く聞く（2〜3 問まで。専門用語は使わない）。

1. 何をするアプリか、誰が使うか（役割は何種類か。例: 申請する人と承認する人）
2. 使うアプリ ID（`apps` に出ている、運用者が登録した ID から選ぶ。後から変えられない）
3. アプリのアイコン: 手持ちの画像を使うか、目的から候補を描いて選ぶ「おまかせ」か

```sh
node "<skill>/scripts/appbase.mjs" new <作る場所>/<フォルダ名> --id <アプリID> --name "<表示名>"
```

- ひな形（`docs/app.md` を含む）・`appbase.json`（クラウドビルド用のツールチェーン設定）・SDK（`ui/vendor/appbase-sdk`）・`npm install`・git の最初のコミットまで行われる。
- すでにクラウドに公開済みの自分のアプリを別の端末で取り出したいときは `appbase.mjs pull <アプリID> <フォルダ> [--env prod|staging] [--version <番号>]` を使う。既存の旧作業コピーをクラウドビルドへ切り替えるときは `appbase.mjs migrate <フォルダ>` を実行する。
- できたフォルダの `AGENTS.md`（`CLAUDE.md` から読まれる）に、アプリの中で守る規則と AppSpec の中心の文書がある。別の文書は同じフォルダの `reference/` にある。以後の作業はそのフォルダで行う。
  その中の「最後のメッセージ」「```question ブロック」の書式は Mac アプリの AI 向けなので、Claude Code / Codex / Antigravity では普段どおり会話でよい。

**アイコンは必須**（会社のアプリ一覧の絵とファビコンになる）。新しく作ったら、または `icon` のないアプリを直すときは、
[icon.md](references/icon.md) の手順で用意する: 手持ちの画像を使うか「おまかせ」かを聞き、おまかせならアプリの目的をシンボルにした SVG を3案描いて見せ、選んでもらってから `ui/public/icon.svg` と `spec/app.yaml` の `icon: icon.svg` に入れる。

## 3. 作る・直す

**必ず [develop.md](references/develop.md) と [develop-example.md](references/develop-example.md)（見本と落とし穴）を読んでから** spec と画面を書く。要点:

- **変更前**: `docs/app.md`（および関連する `docs/*.md`）を先に読み、業務背景・用語・触ってはいけない制約を踏まえて作業する。
- 変更してよいのは `spec/`、`ui/src/`、`ui/public/`、`server/`（定期ジョブ `server/jobs/*.ts` を使うとき）、`docs/`（小文字 `.md` ファイルのみ。リンク不可）、`tests/`（`*.yaml`）だけ。npm の依存の追加、`ui/package.json`・`ui/build.mjs`・`ui/vendor/` の変更はしない。
- **変更後**: 会話で決まった仕様・用語・制約や、追加・変更した設定値・外部接続・Webhook・定期ジョブ・画面の運用メモを `docs/app.md` へ自動で更新する。`## 概要と業務の流れ` が埋まったら初期マーカー `<!-- appbase-doc-template -->` を外す。業務窓口や外部キーの再発行手順など AI が判断できない事実だけ、利用者に 1〜2 問で確認して埋める。
- **テスト**: spec を変えたら、会話と差分から守るべき境目のテストを `tests/<名前>.yaml` に足す・直す（形は `tests/example.yaml` と同じ `format: 1`・`users`・`steps`・`expect`。`_` や `.` で始まる名前は流れない）。利用者には YAML を見せず、「『3万円ちょうどは領収書なしで出せる』を守る確認を足しました」のように守っている決まりを 1 文で伝える。テストが落ちたら「『申請者は承認できない』が守られなくなります。今回の変更でそうしたいですか」と業務の言葉で聞き、spec とテストのどちらを直すか決める。
- 状態の変更（申請・承認など）は commands で宣言する。権限は spec に書き、画面でボタンを隠すことを権限の代わりにしない。
- 値の入った項目の ID を変えたり消したり型を変えたりしない（公開時に拒否される）。追加は安全。
- ユーザーのデータは React のテキストとして表示する。`innerHTML`・`dangerouslySetInnerHTML`・外部スクリプト・外部への `fetch` は使えない（外部の API は `connections` の宣言と `client.connections.request` で。`reference/connections.md`）。
- 画面の文言は平易な日本語。

仕上げに毎回:

```sh
node "<skill>/scripts/appbase.mjs" check <アプリのフォルダ>       # クラウドで spec と docs/ を検査し tests/ を流す → 型チェック → ビルド（ui/dist） → アイコンの確認
node "<skill>/scripts/appbase.mjs" verify-ui <アプリのフォルダ>   # ヘッドレスブラウザで画面の自動検証（描画・Console/例外・通信/CSP・初回書込なし・レイアウト・役割別表示）
```

- `verify-ui` は `ui/dist` を AppSpec 駆動のモック API と本番同等の CSP で開き、実データや外部 API には一切触れずに検証する。不合格（`fail`）が出たらエラー内容を直して再ビルド・再検証を最大 3 ラウンドまで行い、3 ラウンドで直らなければ未解消の項目を利用者に伝える。`docs/app.md` の画面要件と突き合わせて確認結果を報告する。Chrome / Chromium がない端末では `untested` となり公開を止めない。
- テストが大きくて `check` で流せないときは、`stage` の後にクラウドで流れる（結果は `status`）。

`check` と `stage` は、アイコン（`spec/app.yaml` の `icon` と `ui/public` のファイル）がないと止まる。そのときは [icon.md](references/icon.md) の手順で用意する。

エラーがなくなるまで直し、`docs/app.md` の更新を確認してから git にコミットする。

## 4. 公開する（ステージング → 本番 → 戻す）

[deploy.md](references/deploy.md) の手順で行う。要点:

```sh
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "<利用者向けの変更の説明>"   # check の後に実行。ソースと docs/ を送信してクラウドでビルドし、ステージングへ公開
node "<skill>/scripts/appbase.mjs" pull <アプリID> <展開先フォルダ> [--env prod|staging]         # 公開済みの自分のアプリのソースと docs/ をクラウドから取得
node "<skill>/scripts/appbase.mjs" migrate <アプリのフォルダ>                                    # 旧作業コピーに appbase.json を作ってクラウドビルドへ移行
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

## 4b. データを外から読めるようにする

利用者が「アプリのデータをスクリプト・表計算・ほかのツールから読みたい」と頼んだら、[deploy.md](references/deploy.md) の「データを外から読めるようにする」に従う。読むだけで、AppSpec には書かない。

```sh
node "<skill>/scripts/appbase.mjs" expose <アプリID> --env staging --file <申請の JSON>   # 集計と一覧（項目）を環境ごとに申請する
node "<skill>/scripts/appbase.mjs" expose <アプリID> --status                             # 申請の状態と、定義が変わって閉じた項目
```

- spec を読んで、目的に要る集計と一覧の項目だけを選ぶ（一覧には並べ替えられる項目を入れる）。`description` に何に使うかを書く。申請はその環境で動いているビルドで検査される。
- 許可はテナントの管理者が管理画面の組織ページ「外からの読み取り」で、トークンは読む人本人が「アカウント設定」→「アクセストークン」で発行する。
- **トークンを利用者に聞かない・会話に貼ってもらわない・ファイルやコードに書かない。** 例のコードは、本人が環境変数やスクリプトのプロパティに入れた値を読む形で書く。
- 許可した項目が読む定義を変えて公開したら、`expose --status` で閉じた項目を確かめ、申請し直す。
- AI のアプリ（claude.ai・Claude Desktop・ChatGPT）からつなぐときは、MCP の URL `<アプリの URL>/api/mcp` を案内する。テナントの管理者の許可が前提で、本人が同意の画面で許可する。ツールは読むだけ。Claude Code（この端末への戻り先）は今はつながらない。申請が変わったらつなぎ直す（[deploy.md](references/deploy.md) の「AI のアプリ（MCP）からつなぐ」）。

## 4c. テナント共通ナレッジベースを読み書きする

会社全体で共有する Markdown ナレッジベース（スペース・目次・最大 10 MiB の長大文書）を参照・更新するときは [knowledge.md](references/knowledge.md) に従い `appbase-kb.mjs` を使う。

```sh
node "<skill>/scripts/appbase-kb.mjs" spaces
node "<skill>/scripts/appbase-kb.mjs" tree <space>
node "<skill>/scripts/appbase-kb.mjs" read <space>/<path>
node "<skill>/scripts/appbase-kb.mjs" push <local-file.md> <space>/<path>
node "<skill>/scripts/appbase-kb.mjs" pull <space[/prefix]> <local-dir>
```

- 新しいアプリを作るときは、テナントのナレッジベースから業務ルール・用語定義・KPI 定義を参照するか利用者に確認し、会社の前提に沿った AppSpec と UI を作れる。
- AI クライアント（MCP）からは `<サービスサイト URL>/knowledge-api/mcp`（読むだけ）でつなげる（管理者がナレッジ画面で MCP 連携を有効にしている場合）。

## 4d. データを一括エクスポート・ステージング初期化する

利用者が「データを一括エクスポートしたい」「ステージング環境のテストデータを初期化したい」と頼んだときは、`login --data`（`scope=deploy_data`）で承認した端末から実行する。データの一括インポート（CSV/JSON）は管理画面の「データ」タブ（またはローカル CLI）で行う。

```sh
node "<skill>/scripts/appbase.mjs" export <アプリID> --entity <エンティティID> [--env staging|prod] [--format json|csv] [--out <パス>]
node "<skill>/scripts/appbase.mjs" reset-staging <アプリID> --confirm <アプリID> [--wait]
```

- `reset-staging` は **`staging` 環境専用**。本番（`prod`）のデータ初期化は API・CLI・画面すべてで拒否される。実行前に必ず利用者へステージングの全レコード消去を確かめてから `--confirm <アプリID>` を付ける。

## 5. 困ったとき

[troubleshoot.md](references/troubleshoot.md) を見る。アカウントや登録の準備は [setup.md](references/setup.md)。

## やってはいけないこと

- API キー・パスワード・トークン（外から読むためのアクセストークンも）を聞き出す、会話に貼ってもらう、コード・spec・`docs/`・設定値・申請の JSON に書く、資格情報のファイルを読む・表示する。
- 公開前の検査（`check`）を飛ばしてステージングに出す。
- 利用者に確かめずに本番へ出す（promote）・戻す（rollback）・本番の操作を再開／取り消す。
- 失敗した公開を、状態を確かめずに同じコマンドで何度も繰り返す。
- 他人のアプリを公開しようとする、運用者の権限や AWS の認証情報を求める。
- `ui/vendor/appbase-sdk` やスクリプトを書き換えて制限を回避する。足りない機能は「AppBase にまだない」と伝える。

## 利用者への最後の案内（例）

```
ステージングに出しました（バージョン 3）。
  ステージング: https://staging.<app-host>.<domain>/
  管理画面（データ・設定値・共有）: <管理画面のURL>/login

確かめて問題なければ「本番に出して」と言ってください。同じものを本番に出します。
うまくいかなければ一つ前のバージョンに戻せます（データは戻りません）。
```

`<app-host>` はアプリ ID の `_` を `-` にしたもの。アプリを開くには、管理画面にログインしてからアプリを開く。
