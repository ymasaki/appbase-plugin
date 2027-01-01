# 初期セットアップ

AppBase のクラウドでアプリを作って公開するまでに、一度だけ行う準備。上から順に、終わっているものは飛ばす。
AI はこの手順を利用者に案内する。**パスワード・認証アプリのコード・トークンを利用者に聞かない。**

## 1. AppBase のアカウント（利用者がブラウザで行う）

AppBase は招待制。会社（テナント）ごとに運用者が用意したクラウドがあり、その会社のメンバーになって初めて使える。

1. **運用者に、登録を許可するメールアドレスとして自分のアドレスを追加してもらう。**
   AppBase の共有ログイン（Cognito）は、許可されたアドレスでしか新しく登録できない。
2. **会社の最高管理者から「組織への招待リンク」をもらう。** 管理画面の「管理」→「メンバー」→「メンバーを招待」で作れる（7 日間・1 回だけ有効）。
3. 招待リンクを開き、表示名を入れて「登録・ログインへ進む」を押す。許可されたメールアドレスでアカウントを登録する。
   メールの確認コードと、認証アプリ（Google Authenticator など）による二段階認証の設定が必要。
4. 登録が終わると、その会社の管理画面（`<管理画面のURL>/`）に入れる。このアドレスを控えておく。

ゲスト（社外の人）は管理画面に入れないため、公開もできない。メンバーとして招待してもらう。

## 2. 使うアプリ ID（自分で決める）

アプリ ID は、アプリを区別する名前で URL にもなる。英小文字で始まり、英小文字・数字・`_` だけで 40 文字まで（末尾の `_` と、`www`・`ops` は使えない。例: `expense_request`）。会社のメンバーなら、空いている ID を決めて最初に `stage`（または `request`）すると自分のアプリとして登録され、アプリオーナーになる。事前の登録や依頼は要らない。

会社によっては、テナント管理者がアプリの作成を申請制にしているか、禁止している。`appbase.mjs apps` の最後の行と `check` の「注意」に出る。

| 表示 | すること |
|---|---|
| 申請は要りません | そのまま `new` → `check` → `stage` |
| テナント管理者の承認が必要です | `appbase.mjs request-app <アプリID> --purpose "<何のアプリか>"` で申請する。承認されたかは `appbase.mjs request-app <アプリID> --status` で確かめる。承認の後に `stage` |
| テナント管理者が禁止しています | 申請もできない。必要なら利用者からテナント管理者に相談してもらう |

`app_id_taken`（ほかの人のアプリで使われています）で止まったら、別の ID にする。

## 3. ツール（この PC）

| ツール | 確かめ方 | 入れ方 |
|---|---|---|
| Node.js 20 以上（npm を含む） | `node --version` | https://nodejs.org の LTS、または `brew install node` / `winget install OpenJS.NodeJS.LTS` |
| git | `git --version` | macOS は `xcode-select --install`、Windows は https://git-scm.com |
| Claude Code・Codex・Antigravity のどれか | `claude --version` / `codex --version` / `agy --version` | 各製品の案内 |

Rust・AWS の CLI・AppBase の Mac アプリは要らない。

## 4. プラグインを入れる

Claude Code:

```sh
claude plugin marketplace add ymasaki/appbase-plugin
claude plugin install appbase@appbase
```

Codex:

```sh
codex plugin marketplace add ymasaki/appbase-plugin
codex plugin add appbase@appbase
```

Antigravity（公開リポジトリから直接入れる。同じコマンドで入れ直すと更新）:

```sh
agy plugin install https://github.com/ymasaki/appbase-plugin
```

入れたら Claude Code / Codex / Antigravity を起動し直す。更新は README の「更新」を見る。

## 5. ログイン（端末の承認）

Claude Code / Codex / Antigravity に「AppBase にログインして」と頼むと、AI が次を実行する。

```sh
node "<skill>/scripts/appbase.mjs" login-start <管理画面のURL>
node "<skill>/scripts/appbase.mjs" login-wait
```

表示されたアドレスを、コマンドを実行しているパソコンのブラウザで開き、AppBase にログインして、照合コードが同じことを確かめて「承認する」を押す。承認の結果はブラウザから同じパソコンのコマンドへ渡るので、別のパソコンやスマートフォンのブラウザで承認しても完了しない。
ブラウザが別のパソコンにある・ブラウザのない環境（SSH 先やクラウドの開発環境など）では、`login-start <管理画面のURL> --remote` を使う。このログインは、ログインの結果に「まだ本番の操作ができません」と出たら、本人が管理画面の「端末のログイン」で行のメニュー「本番の操作を許可する」を選ぶまで、本番への公開・本番を戻す操作・本番データの書き出し・本番のログの取得ができない（ステージングまでの操作はできる。管理画面で「本番データ操作」を許可したアプリの本番データの書き出しは、この許可がなくてもできる）。
90 日間有効。管理画面の左下の自分の名前から「アカウント」→「端末のログイン」で一覧と取り消しができる。

## 6. 確かめる

```sh
node "<skill>/scripts/appbase.mjs" whoami   # 名前・会社・サービス、本番の操作が許可されているかが出る
node "<skill>/scripts/appbase.mjs" apps     # 登録してもらったアプリ ID が出る
```

ここまでできたら、Claude Code / Codex / Antigravity に「AppBase で〜のアプリを作って」と頼めばよい。
