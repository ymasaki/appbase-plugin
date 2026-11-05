# クラウドに公開する（ステージング → 本番 → 戻す）

コマンドはすべて `node "<skill>/scripts/appbase.mjs" <コマンド>` の形で実行する（パスは引用符で囲む。パスに空白があっても、zsh でも動く）。API の詳細は [api.md](api.md)。

## 前提

- `node "<skill>/scripts/appbase.mjs" whoami` でログインできている（[setup.md](setup.md)）。
- アプリ ID が `node "<skill>/scripts/appbase.mjs" apps` に出ている。自分のアプリか、オーナーのいないアプリ。
- アプリのフォルダで `node "<skill>/scripts/appbase.mjs" check .` が通り、git にコミット済み。

## 初回

```sh
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "最初の版"
```

- `stage` は、クラウドでの spec の検査、型チェックとビルド（`ui/dist`）、アップロード、公開前の検査（AppSpec・画面のファイル・実データとの互換）を行い、
  版の番号を 1 つ上げてステージングに出す。最初の `stage` で自分がそのアプリのオーナーになる。
- オーナーはアプリのすべての役割を持つので、そのままステージングを開いて試せる。
- URL: ステージング `https://staging.<app-host>.<domain>/`、本番 `https://<app-host>.<domain>/`（`<app-host>` は ID の `_` を `-` にしたもの）。
  アプリを開くには、まず管理画面 `https://www.<domain>/login` にログインし、ホームからアプリを開く。アプリのホストでパスワードは入力しない。
- ほかの人に使わせるときは、管理画面のアプリの「共有」タブで、人と役割を決める（招待リンクも作れる）。

## 更新

```sh
git -C <アプリのフォルダ> add -A && git -C <アプリのフォルダ> commit -m "<変更の要約>"
node "<skill>/scripts/appbase.mjs" stage <アプリのフォルダ> --notes "<利用者向けの変更の説明>"
```

URL は変わらない。ブラウザで再読込すると新しい版になる。

## 本番に出す・戻す

**利用者に確かめてから実行する。** `--confirm-production` は、利用者がこの会話で本番に出す・戻すことを明確に頼んだときだけ付ける。

```sh
node "<skill>/scripts/appbase.mjs" promote <アプリID> --confirm-production                  # ステージングで動いているビルドを、そのまま本番へ
node "<skill>/scripts/appbase.mjs" rollback <アプリID> --env prod --confirm-production      # 本番を一つ前の版へ
node "<skill>/scripts/appbase.mjs" rollback <アプリID> --env staging                        # ステージングを一つ前の版へ（確認は不要）
node "<skill>/scripts/appbase.mjs" status <アプリID>                                        # 各環境の版、止まっている操作
```

- 新しいビルドを本番に直接出す方法はない。必ずステージングを通る。
- 戻してもデータは戻らない。戻し先の定義が今のデータと合わない場合（新しく足した状態の値が使われているなど）は拒否される。
- ステージングと本番のデータは別。本番で使う人の共有は、本番の環境で別に設定する。

## 結果がわからなかったとき

時間切れ（29 秒）や通信の失敗で結果がわからないと、スクリプトは自動で `status` を表示して止まる。**同じコマンドを繰り返さない。**

- 止まっている操作がない → 表示された版を、元の操作の結果として期待する版と見比べる。
  - `stage` だった場合: 期待どおりなら完了。古いままなら、もう一度 `stage`（アップロードからやり直す）。
  - `promote`・`rollback`・`resume`・`cancel` だった場合: 期待どおりなら完了。違うときは、同じ操作も別の操作も実行せず、利用者に状況を伝えてどうするか確かめる。
- 止まっている操作がある（アプリが「公開作業中」のまま） → 利用者に状況を伝え、どちらにするか確かめる。

```sh
node "<skill>/scripts/appbase.mjs" resume <操作ID> --app <アプリID> [--confirm-production]   # 同じ公開をやり直して完了させる
node "<skill>/scripts/appbase.mjs" cancel <操作ID> --app <アプリID> [--confirm-production]   # 前の版で再開する（初回なら未公開に戻る）
```

その操作が本番（`prod`）なら `--confirm-production` が要る。

## 管理画面でできること

`https://www.<domain>/` から: データの閲覧、設定値（properties）、定期実行（トリガー）、共有と役割、利用状況、端末のログインの一覧と取り消し。
アプリの環境（staging / prod）ごとに別々に設定する。
