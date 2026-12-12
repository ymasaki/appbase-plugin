# クラウドに公開する（ステージング → 本番 → 戻す）

コマンドはすべて `node "<skill>/scripts/appbase.mjs" <コマンド>` の形で実行する（パスは引用符で囲む。パスに空白があっても、zsh でも動く）。API の詳細は [api.md](api.md)。

## 前提

- `node "<skill>/scripts/appbase.mjs" whoami` でログインできている（[setup.md](setup.md)）。
- アプリ ID が `node "<skill>/scripts/appbase.mjs" apps` に出ている。自分のアプリか、アプリオーナーのいないアプリ。
- アプリのフォルダで `node "<skill>/scripts/appbase.mjs" check .` が通り、git にコミット済み。

## 初回

```sh
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "最初のバージョン"
```

- `stage` は、`appbase.json` がある作業コピーでは型チェック後にソース一式（`spec/`・`ui/src/`・`ui/public/`・`server/`・`docs/`・`tests/`）を送信し、クラウド上の隔離ビルダーでビルドと公開前検査を行ってからステージングに出す（ソースはクラウドに保存され、後で `pull` できる。`docs/` があるときは `format: 2`、`tests/` があるときは `format: 3` として送信する）。`appbase.json` がない旧作業コピーでは従来どおり手元ビルドを送信し、移行コマンドを案内する。アプリオーナーのいないアプリでは、最初に `stage` または `request` でアプリを確保した人がアプリオーナーになる。
- **`stage` 時は必ず会話内容から変更内容を要約した `--notes` を付ける。**
- アプリオーナーはアプリのすべての役割を持つので、そのままステージングを開いて試せる。
- URL: ステージング `https://staging.<app-host>.<domain>/`、本番 `https://<app-host>.<domain>/`（`<app-host>` は ID の `_` を `-` にしたもの）。
  アプリを開くには、まず管理画面 `https://www.<domain>/login` にログインし、ホームからアプリを開く。アプリのホストでパスワードは入力しない。
- ほかの人に使わせるときは、管理画面のアプリの「共有」タブで、人と役割を決める（招待リンクも作れる）。

## 外部の接続の申請

spec に `connections`（外部の API）があり、会社の方針で許されていない接続があると、`stage` は「外部アクセスの申請が必要です」で止まり、接続ごとの理由を表示する。

```sh
node "<skill>/scripts/appbase.mjs" request <アプリのフォルダ>   # 許されていない接続ごとに申請を出し、接続ごとの状態を表示する
```

- 初回公開の前にも申請できる。アプリオーナーが未設定なら、申請する人がアプリオーナーになる。
- テナントの管理者が、管理画面の組織ページ「外部アクセス」で承認する。承認されたら、もう一度 `stage` する。
- 却下されたら、利用者に理由（組織ページのメモ）を確かめ、接続の定義を直してから申請し直す。
- 接続の宣言（送り先・メソッド・役割・認証）を変えると、承認は引き継がれない。もう一度 `request` する。

## 更新

```sh
node "<skill>/scripts/appbase.mjs" check <アプリのフォルダ>
git -C <アプリのフォルダ> add -A && git -C <アプリのフォルダ> commit -m "<変更の要約>"
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "<利用者向けの変更の説明>"
```

- 機能の追加・変更に合わせて `docs/app.md` も更新してから `check` と `stage` を行う。`docs/` のみを更新した場合もそのまま `stage` できる。
- URL は変わらない。ブラウザで再読込すると新しいバージョンになる。

## クラウドからソースを取り出す・旧作業コピーを移行する

```sh
node "<skill>/scripts/appbase.mjs" pull <アプリID> <展開先フォルダ> [--env prod|staging] [--version <番号>]   # 公開済みソースをクラウドから取得して作業コピーを復元
node "<skill>/scripts/appbase.mjs" migrate <アプリのフォルダ>                                                   # 既存の旧作業コピーを検証し appbase.json を追加してクラウドビルドへ移行
```

- `pull` はアプリオーナー本人だけが使え、ダウンロード後に SHA-256 を検証して `spec/`・`ui/src/`・`ui/public/`・`server/`・`docs/`（`format: 2` 以上）・`tests/`（`format: 3` のとき）、ツールチェーン（`ui/package.json`・`ui/tsconfig.json`・`ui/build.mjs`・SDK）、`AGENTS.md`・`reference/` を復元し、`npm install` と git 初期化まで行う。
- `migrate` は `ui/package.json` に標準外の npm 依存がないことと `ui/build.mjs` が標準構成であることを確認してから `appbase.json` を作成する。`docs/app.md` がまだない場合は、本番公開前に既存コードから下書きを作るよう案内を出す。

## 本番に出す・戻す

**利用者に確かめてから実行する。** `--confirm-production` は、利用者がこの会話で本番に出す・戻すことを明確に頼んだときだけ付ける。

```sh
node "<skill>/scripts/appbase.mjs" status <アプリID>                                                                    # 各環境のバージョン・世代、ドキュメント確認結果、テストの結果、止まっている操作
node "<skill>/scripts/appbase.mjs" rerun-tests <アプリID>                                                               # ステージングのテストを今のエンジンで流し直す
node "<skill>/scripts/appbase.mjs" promote <アプリID> --confirm-production --expected-generation <ステージング世代>      # 確認したステージング世代のビルドを本番へ
node "<skill>/scripts/appbase.mjs" rollback <アプリID> --env prod --confirm-production                                  # 本番を一つ前のバージョンへ
node "<skill>/scripts/appbase.mjs" rollback <アプリID> --env staging                                                    # ステージングを一つ前のバージョンへ（確認は不要）
```

- 本番へ出す前は `status` で `staging.generation` とドキュメント確認（`passes_prod_floor`・概要・注意）を確認して利用者に伝え、明示的な承認のうえで `--expected-generation <ステージング世代>` を指定して `promote` する（確認後に別ビルドが `stage` された場合は `409 staging_changed` で止まる）。
- `tests/` のあるアプリは、`stage` の後にクラウドでテストが流れる。`status` で結果を確かめ、全部通ってから `promote` する。落ちたテストがあると `422 tests_failed`、結果待ちは `409 tests_pending`、不明は `409 tests_unknown` で止まる（後の 2 つは待つか `rerun-tests`）。本番にあったテストをなくすと `409 tests_removed` で止まり、テストを外すことに利用者が明確に同意したときだけ `--confirm-tests-removed` を付ける。
- ゲートが有効なセルで `docs/app.md` が未作成・未編集・概要不足のソース付きアプリを `promote` しようとすると `422 doc_required` で止まる。不足項目を確認して AI が `docs/app.md` を補完し、`check` → `stage` → `status` をやり直してから再度 `promote` する。
- オンラインソース導入前のレガシービルドの昇格と、`rollback` はドキュメント床ゲートの対象外。
- 新しいビルドを本番に直接出す方法はない。必ずステージングを通る。
- 戻してもデータは戻らない。戻し先の定義が今のデータと合わない場合（新しく足した状態の値が使われているなど）は拒否される。
- ステージングと本番のデータは別。本番で使う人の共有は、本番の環境で別に設定する。

## 結果がわからなかったとき

時間切れ（29 秒）や通信の失敗で結果がわからないと、スクリプトは自動で `status` を表示して止まる。**同じコマンドを繰り返さない。**

- 止まっている操作がない → 表示されたバージョンを、元の操作の結果として期待するバージョンと見比べる。
  - `stage` だった場合: 期待どおりなら完了。古いままなら、もう一度 `stage`（アップロードからやり直す）。
  - `promote`・`rollback`・`resume`・`cancel` だった場合: 期待どおりなら完了。違うときは、同じ操作も別の操作も実行せず、利用者に状況を伝えてどうするか確かめる。
- 止まっている操作がある（アプリが「公開作業中」のまま） → 利用者に状況を伝え、どちらにするか確かめる。

```sh
node "<skill>/scripts/appbase.mjs" resume <操作ID> --app <アプリID> [--confirm-production]   # 同じ公開をやり直して完了させる
node "<skill>/scripts/appbase.mjs" cancel <操作ID> --app <アプリID> [--confirm-production]   # 前のバージョンで再開する（初回なら未公開に戻る）
```

その操作が本番（`prod`）なら `--confirm-production` が要る。

## データを外から読めるようにする（スクリプト・表計算・ほかのツール）

利用者が「このアプリのデータをスクリプトや表計算から読みたい」と頼んだときの手順。読むだけ（書き込み・コマンドは外からできない）。AppSpec には書かない。API の詳細は [api.md](api.md) の「外からの読み取りの申請」「外からの読み取り」。

1. **申請を作る。** アプリの `spec/entities/*.yaml` を読み、利用者の目的に要るものだけを選ぶ。
   - 集計: エンティティの `summaries` にある集計の `id`。集計は行を出さずに数と合計だけを出すので、件数や合計で足りるなら集計を選ぶ。
   - 一覧: エンティティごとに 1 つ、`fields` は目的に要る項目だけ。並べ替えられる項目（保存される項目・`created_at`・`updated_at`）を 1 つ以上入れる。`created_at` を入れると、外から読むときに並べ替えを省ける。`file` の項目は入れられない。
   - 集計と一覧は合わせて 20 まで。`description` に、何のために読むか（例「部門ごとの月次の経費を表計算に取り込む」）を 500 字以内の平易な日本語で書く。テナントの管理者はこれと AppBase が作る説明を読んで決める。
   - 申請は JSON のファイルにする（アプリの git には入れなくてよい。トークンは書かない）。

   ```json
   {"description": "部門ごとの月次の経費を表計算に取り込む",
    "summaries": [{"entity": "expense", "summary": "by_department_month"}],
    "lists": [{"entity": "expense", "fields": ["title", "amount", "department", "created_at"]}]}
   ```

2. **環境ごとに申請する。** その環境で動いているビルドで検査されるので、先に公開しておく。まずステージングで申請して確かめ、本番に出した後に本番の申請を出す（申請・許可・トークンは環境ごとで、本番に写らない）。

   ```sh
   node "<skill>/scripts/appbase.mjs" expose <アプリID> --env staging --file <申請の JSON>   # 申請し、管理者が読む説明を表示する
   node "<skill>/scripts/appbase.mjs" expose <アプリID> --status                             # 申請の状態（許可待ち・許可済み…）と閉じた項目
   ```

   拒否されたら、表示された理由（項目がない・並べ替えられる項目がないなど）に合わせて JSON を直して出し直す。同じ環境に出し直すと、許可待ちの古い申請は取り下げになる。

3. **テナントの管理者が許可する。** 利用者に「会社のテナントの管理者に、管理画面の組織ページ『外からの読み取り』で許可してもらってください」と伝える。管理者は環境・項目ごとの説明・`description` を見て、許可・却下する（取り消しもそこで行う）。
4. **メンバーがトークンを発行する。** 読む人本人が、管理画面の「アカウント設定」→「アクセストークン」で、アプリと環境を選んで発行する（期限は最長 90 日、既定 30 日。1 人 20 個まで）。値は 1 回だけ表示される。**AI はトークンを聞かない・受け取らない・ファイルや会話に書かない。** 利用者には「表示された値を、使うツールの秘密の置き場所（環境変数・スクリプトのプロパティなど）に自分で入れてください」と伝える。
5. **外から読む。** 何が読めるかは `GET /api/ext/v1` が返す。トークンは本人が入れた置き場所から読む形でだけ書く。

   ```sh
   # 端末: トークンは本人が環境変数 APPBASE_TOKEN に入れておく（例: read -rs APPBASE_TOKEN; export APPBASE_TOKEN）
   curl -sS "https://staging.<app-host>.<domain>/api/ext/v1" -H "Authorization: Bearer $APPBASE_TOKEN"
   curl -sS -X POST "https://staging.<app-host>.<domain>/api/ext/v1/lists/expense" \
     -H "Authorization: Bearer $APPBASE_TOKEN" -H "Content-Type: application/json" \
     -d '{"where": [{"field": "department", "op": "eq", "value": "営業"}], "order": {"field": "created_at", "dir": "desc"}, "limit": 100}'
   ```

   ```js
   // Google Apps Script: トークンは本人がスクリプトのプロパティ APPBASE_TOKEN に入れておく
   function readExpenses() {
     const token = PropertiesService.getScriptProperties().getProperty('APPBASE_TOKEN');
     const base = 'https://staging.<app-host>.<domain>/api/ext/v1';
     const records = [];
     let after = null;
     do {
       const res = UrlFetchApp.fetch(base + '/lists/expense', {
         method: 'post', contentType: 'application/json', muteHttpExceptions: true,
         headers: { Authorization: 'Bearer ' + token },
         payload: JSON.stringify({ order: { field: 'created_at', dir: 'desc' }, limit: 500, after: after }),
       });
       const body = JSON.parse(res.getContentText());
       if (res.getResponseCode() !== 200) throw new Error(body.message);
       records.push(...body.records);
       after = body.next;
     } while (after);
     return records;
   }
   ```

   - 一覧の続きは、応答の `next` をそのまま次の `after` に渡す（`null` で終わり）。1 回 500 件まで。
   - 集計は `POST /api/ext/v1/summaries/<エンティティ>/<集計>`（本文 `{}` か、グループの項目での `where`）。一件は `GET /api/ext/v1/lists/<エンティティ>/<id>`。
   - 読めるのは、そのメンバーが画面で読める行と項目のうち、許可された申請に書いたものだけ。
   - ブラウザのページ（`Origin` を送るもの）からは呼べない。サーバーやスクリプトから呼ぶ。

**アプリを更新するとき**: 許可した項目が読む定義（項目・権限・規則・集計・計算式）を変えたバージョンを公開すると、その項目だけが閉じる（外から読むと「アプリの定義が変わったため、この項目は閉じています」、`expose --status` に「閉じています」と出る）。公開の後に `expose <アプリID> --status` で確かめ、閉じた項目があれば、同じ環境にもう一度申請して許可を受けるよう利用者に伝える。許可されるまで、その項目は外から読めない。

## AI のアプリ（MCP）からつなぐ

外からの読み取りが許可された環境は、AI のアプリ（claude.ai・Claude Desktop・ChatGPT など、MCP のカスタムコネクタを持つもの）からも読める。読むだけ（ツールはすべて読み取り）。AppSpec にも画面にも何も足さない。

1. **前提**: その環境に、テナントの管理者が許可した外からの読み取りの申請がある（上の手順の 1〜3）。許可がない環境はつなげない。
2. **MCP の URL**: アプリの URL の末尾に `/api/mcp`。ステージングは `https://staging.<app-host>.<domain>/api/mcp`、本番は `https://<app-host>.<domain>/api/mcp`（末尾の `/` なし）。利用者には、AI のアプリのコネクタの追加の画面にこの URL を入れてもらう。トークンやクライアントの秘密は要らない（AppBase が OAuth で案内する）。
3. **本人が許可する**: AI のアプリが AppBase の画面を開く。読む人本人がログインし、同意の画面で AI のアプリの名前（自己申告）・その文書のホスト・戻り先のホスト・アプリと環境・「読むだけ」・許可された項目の説明を確かめて「許可する」を押す。
4. **使う**: AI のアプリには、許可された集計・一覧・一件がツールとして出る（`summary-<エンティティ>-<集計>`・`list-<エンティティ>`・`get-<エンティティ>`）。読める行や項目は、その人が画面で見られる範囲までで、`/api/ext/v1` と同じ。

- 戻り先が `https` の AI のアプリだけがつながる。Claude Code のように、この端末（`localhost`・`127.0.0.1`）へ戻すものは、今はつながらない。Claude Code からは `/api/ext/v1` をトークンで読む（上の手順）。
- 申請が差し替わった（新しい申請の許可・取り消し）ときは、つないだ AI のアプリは読めなくなる。利用者に、AI のアプリからつなぎ直して、新しい内容で許可してもらう。
- つないだ AI のアプリは、本人が「アカウント設定」→「アクセストークン」の「つながっている AI のアプリ」で取り消せる。テナントの管理者は組織ページ「外からの読み取り」で全員の分を取り消せ、AI のアプリごとに会社全体で止められる。
- **AI はつなぐための値（コード・トークン）を聞かない・受け取らない。** 許可は本人がブラウザで行う。

## 管理画面でできること

`https://www.<domain>/` から: 仕様（`docs/app.md`・自動生成仕様・リリース履歴・取得コマンド）、データの閲覧・CSV/JSON 一括エクスポート・一括インポート・ステージングデータの初期化（`staging` のみ）、設定値（properties・運用メモ）、外部の接続（秘密の値・止める・公開停止からの再開・運用メモ）、定期実行（トリガー・ジョブ実行者と運用メモ）、共有と役割（画面ごとのメモ）、利用状況、端末のログインの一覧と取り消し、アクセストークンの発行と取り消し・つながっている AI のアプリの取り消し（「アカウント設定」）。テナントの管理者は組織ページで外部アクセスと外からの読み取り（AI のアプリの取り消しと停止を含む）を決める。
アプリの環境（staging / prod）ごとに別々に設定する。

## データの一括エクスポート・ステージングの初期化

公開 API からデータ一括エクスポートやステージング初期化を行うには、`--data` を付けてブラウザで権限を承認したトークンを使う（従来の公開用トークンでは 403 で拒否される）。

```sh
node "<skill>/scripts/appbase.mjs" login-start https://www.<domain> --data
node "<skill>/scripts/appbase.mjs" login-wait
node "<skill>/scripts/appbase.mjs" export <アプリID> --entity <エンティティID> --env staging --format csv --out ./export.csv
node "<skill>/scripts/appbase.mjs" reset-staging <アプリID> --confirm <アプリID> --wait
```

- 一括エクスポートはキーセットページングで全件を取得する。CSV では表計算ソフトの数式誤実行を防ぐため、先頭が `=` / `+` / `-` / `@` / タブ / 改行の文字列に `'` を前置する（一括インポート時も `'` を自動で外さない）。
- `reset-staging` は **`staging` 環境専用**で、本番（`prod`）への実行は常に拒否される。完了まで待つ場合は `--wait` を付ける。
- CSV / JSON の一括インポート（ドライラン検証・分割投入）は、管理画面のアプリ「データ」タブ（またはローカル環境では `appbase import`）で行う。
