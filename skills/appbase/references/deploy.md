# ステージングで確かめてから本番へ出す

手元の作業フォルダで `appbase.mjs whoami`、`apps`、`status <アプリID>` を使い、会社、環境、利用者、アプリを確かめる。利用者が許可した範囲でのみ進める。コマンドの `<cli>` はこのスキルの `scripts/appbase.mjs`。

## 検査とステージング

```sh
(cd <作業フォルダ>/ui && npm run check)
node <cli> test <作業フォルダ>     # 手元で動く環境だけ（local.md）
node <cli> check <作業フォルダ>
node <cli> verify-ui <作業フォルダ> --shots <確認用フォルダ>
node <cli> stage <作業フォルダ> --notes "経費の申請と承認を追加"
node <cli> status <アプリID>
```

`check` はテストが 0 件でも関数の説明を確かめる。アプリの定義とサーバー処理だけでも送信上限を超えるときは、手元で `test` を実行する（[local.md](local.md)）。手元のエンジンが使えないなどの理由で説明を確認できなかったら、検査に通るまで `stage` に進まない。

`stage` は、送る内容だけを空のフォルダに置いて画面をビルドし、できた画面と元ソースを一緒に送る。引き継いだ人が同じ画面を作り直せるようにするためで、手元の `ui/node_modules` と `ui/dist/` は使わない。「送る内容だけでは画面をビルドできなかった」と出たら、表示された確認先を直してからやり直す。`--no-build` で避けない。サーバー関数はクラウドでビルドする。ローカルで実行した `check` にテストを含められなかった場合も、ステージングで必ず結果を確認する。テストのあるアプリでは公開候補と同じ変更のテストに通るまで本番へ進めない。`rerun-tests <アプリID>` で再実行できる。

別の端末で続けるときは `node <cli> pull <アプリID> <新しいフォルダ> --env staging` を使う。指定した公開バージョンのソース、テスト、説明を復元する。中のビルドの処理を読んで利用者の了承を得たら `node <cli> trust-build <新しいフォルダ>` を実行する。それまで `check`・`test`・`dev`・`stage` は止まる。作業中のフォルダを消したり、未公開の変更を上書きしたりしない。

## ステージングで試してもらう

公開できたら、`stage` が表示したステージングのアドレスを利用者に伝え、ブラウザで操作してもらう。直したら検査と `stage` を繰り返す。ステージングのデータは本番と別なので、架空のデータを入れて試せる。

- すでにほかの人と共有しているアプリでは、`stage` でその人の画面も新しくなる。試している人がいれば、先に利用者へ伝える。
- 申請者と承認者のように役割で変わる動きは、`tests/` で確かめたうえで、管理画面の「共有」（環境は「ステージング」）で別のメンバーに役割を付けて試してもらう。1 人で切り替えて試すなら、手元の `dev` を使う（[local.md](local.md)）。

## 外部サービスに接続する

`app.json` に接続先、認証方式と利用する役割を書く。接続の目的と送信する内容を説明し、`node <cli> request <作業フォルダ>` で申請する。組織の管理者が許可し、管理画面で環境ごとに必要な秘密を登録する。API キーを会話で受け取らない。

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
- `この端末のログインには本番の操作が許可されていません`（403 `production_not_allowed`）で止まるのは、`login --remote` のログインで本番の操作がまだ許可されていないとき。`whoami` の「本番の操作」で確かめ、利用者本人に管理画面の左下の自分の名前から「アカウント」→「端末のログイン」で、同じログイン ID の行のメニュー「本番の操作を許可する」を選んでもらってからやり直す。本番への公開・本番を戻す・本番の操作の再開と取り消し・本番データの書き出し・本番のログが対象で、ステージングの操作は対象外。
- 新しいビルドを本番に直接出す方法はない。必ずステージングを通る。
- 戻してもデータは戻らない。戻し先にない画面が共有中など公開条件に合わない場合は拒否される。新しいバージョンで保存したデータを前のコードが扱えるかも確認する。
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


## ほかのサービスから読み取る

対象メンバーに許可する読み取りを `reads` として実装し、アプリをステージングで確かめる。例えば次の関数は、自分のメモを返す。更新や外部通信は使えない。

```ts
import type { Context } from "@appbase/sdk/server";

export const reads = {
  async myMemo({ user, db }: Context) {
    const memo = await db.table<{text: string}>("memo").get(user.id);
    return { text: memo?.text ?? "" };
  },
};
```

申請ファイルを用意する。

```json
{
  "env": "staging",
  "description": "本人が自分のメモを表計算に取り込む",
  "reads": [{ "function": "myMemo", "description": "ログインした本人のメモ本文だけを返す" }]
}
```

```sh
node <cli> expose <アプリID> --file <申請ファイル>
node <cli> expose <アプリID> --status
```

管理者の承認後、メンバーはその環境で発行した本人のアクセストークンで `GET /api/ext/v1` を呼び、`entries` と `closed` を確かめる。`POST /api/ext/v1/reads/myMemo` に JSON の `{}` を送ると関数の戻り値を受け取れる。トークンは呼び出し元の秘密管理に登録する。MCP は同じ読み取り関数を承認した範囲で使う。コードや関連設定を更新して閉じた場合は内容を見直して再申請する。本番の許可は別途必要。

## 業務データの出力と初期化

データ操作には `login --data` が要る。対象と出力先を明示して `node <cli> export <アプリID> --table <テーブル名> --env staging --format csv --out <ファイル>` を使う。CSV の各行は ID と JSON のデータを持つ。データは作業フォルダの外で扱う。

ステージングの行だけを変えるときは `login --staging-data` で承認し、`node <cli> edit-staging <アプリID> --table <テーブル名> --file <変更.json> --dry-run` で確かめてから `--dry-run` を外して送る。書き方は [api.md](api.md) の「行の変更」。

本番は初期オフ。アプリオーナーが管理画面「端末のログイン」で `whoami` のログイン ID とアプリを照合してオンにした場合のみ、`edit-prod` と `files-prod` が同じ引数で使える。対象を変えるときはオフにしてから指定し直す。本番の初期化はできない。

ステージングのファイルも扱う場合は `login --staging-data --files` の承認後に `files-staging <アプリID>` と `list`、`add --file <パス>`、`get --id <ID> --out <新規保存先>` のいずれかを使う。アプリの閲覧制限を通さないため、対象は頼まれたファイルに限る。

公開したアプリのサーバー関数のログは `node <cli> logs <アプリID> --env staging --since 1h` で読む。どちらの環境も `login --data` が要る。

`reset-staging` はステージングのデータを消す。影響と対象のアプリ ID を伝え、利用者が明示的に選んだ場合だけ `node <cli> reset-staging <アプリID> --confirm <同じアプリID> --wait` を使う。結果が不明なときは状態を確認する。
