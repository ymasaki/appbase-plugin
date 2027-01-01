# AppBase plugin for Claude Code, Codex and Antigravity

Claude Code / Codex / Antigravity に「AppBase で〇〇のアプリを作って」と頼むと、AppBase のアプリ（TypeScript のサーバー関数と画面。画面の部品は React・Vue・なしなど自由）を作り、
AppBase のクラウドへステージング → 本番 → 戻すまで公開できるようにするプラグインです。
Mac アプリは要りません。公開は AppBase クラウドの公開 API（[API 仕様](skills/appbase/references/api.md)）を通ります。

> このリポジトリに鍵・トークン・パスワードは含まれていません。ログインは、ブラウザで端末を承認したときに、
> その端末にだけ発行されます（90 日間有効）。AI にトークンやパスワードを教える必要はありません。

## 必要なもの

- AppBase のクラウドを使っている会社のメンバーのアカウント（招待制）
- Node.js 20 以上と git
- Claude Code・Codex・Antigravity（`agy`）のどれか

アカウントがまだない場合は、[初期セットアップ](skills/appbase/references/setup.md) の順に準備してください。

## 入れる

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

Antigravity（このリポジトリから直接入れます）:

```sh
agy plugin install https://github.com/ymasaki/appbase-plugin
```

入れたら Claude Code / Codex / Antigravity を起動し直します。

## 更新

Claude Code:

```sh
claude plugin marketplace update appbase
claude plugin update appbase@appbase
```

（Claude Code の `/plugin` → Marketplaces → appbase → 「Enable auto-update」で自動更新にもできます。）

新しいバージョンが出ると、AI が AppBase のコマンドを使ったときに（1 日 1 回まで）GitHub のこのリポジトリのバージョンと比べ、
「新しいバージョンがあります」と更新のコマンドを知らせます。送るのはこのリポジトリの `plugin.json` を読む GET だけで、AppBase のログインの情報やアプリの情報は送りません。
止めるときは環境変数 `APPBASE_NO_UPDATE_CHECK=1` を設定します。
この確認は 0.11.0 から入っています。それより前のバージョンを使っている人は、最初の 1 回だけ、この節の更新コマンド（または自動更新）で 0.11.0 以降にしてください。

Codex:

```sh
codex plugin marketplace upgrade appbase
codex plugin add appbase@appbase
```

Antigravity（同じコマンドで入れ直すと最新になります）:

```sh
agy plugin install https://github.com/ymasaki/appbase-plugin
```

更新したら起動し直します。

## 使い方

1. 「AppBase にログインして。管理画面は <管理画面のURL>/ です」と頼む → 表示されたアドレスをブラウザで開き、照合コードを確かめて「承認する」を押す。
2. 「AppBase で経費の申請と承認ができるアプリを作って。アプリ ID は expense_request」と頼む。
3. 「ステージングに出して」→ 表示されたアドレスをブラウザで開いて試す。直したいところを伝えて、また出してもらう。
4. 「本番に出して」。うまくいかなければ「一つ前に戻して」。

ステージングに出す前に試したいときや、1 人で役割を切り替えて試したいときは、「手元で動かして」とも頼めます（ログイン不要。Apple シリコンの Mac だけ。最初に手元用のエンジンを自動でダウンロードします）。

AI が使うコマンドは `skills/appbase/scripts/appbase.mjs` です（`node appbase.mjs help` で一覧）。

## やめる

```sh
claude plugin uninstall appbase@appbase      # Claude Code
codex plugin remove appbase@appbase          # Codex
agy plugin uninstall appbase                 # Antigravity
```

端末のログインは、管理画面の左下の自分の名前から「アカウント」→「端末のログイン」で取り消せます。
保存された資格情報は `~/.config/appbase/credentials.json` です。

## 中身

| パス | 内容 |
|---|---|
| `skills/appbase/SKILL.md` | AI への手順（作る・検査・公開・戻す） |
| `skills/appbase/references/` | API 仕様、初期セットアップ、アプリの書き方、アイコンの作り方、公開、困ったとき |
| `skills/appbase/scripts/appbase.mjs` | 公開 API を呼ぶスクリプト（Node.js のみ、依存なし） |
| `skills/appbase/scripts/local.mjs` | 手元でのテストと実行（`test`・`dev`）。エンジンの取得と照合 |
| `skills/appbase/assets/` | アプリのひな形、`@appbase/sdk` のソース、サーバーと画面の開発手順（`server-README.md`・`server-reference/`） |
| `.claude-plugin/`、`plugin.json`、`.agents/plugins/` | Claude Code と Codex のマニフェスト（Antigravity は `plugin.json` を読む） |
| `assets/logo.svg` | プラグインのロゴ |
| `LICENSE` | ライセンス（Apache License 2.0） |

このリポジトリは AppBase 本体のリポジトリから組み立てたものです。変更は本体側で行います。

## ライセンス

[Apache License 2.0](LICENSE)。使用・改変・再配布ができます（条件は LICENSE のとおり）。
手元で動かすためのエンジンはこのリポジトリのリリース（`engine-v<バージョン>`）で別に配り、専用の利用条件（同梱の `LICENSE.txt`）が適用されます。
「AppBase」の名前とロゴの使用は含みません（LICENSE の 6）。サービスの利用には、別途サービスの条件が適用されます。
