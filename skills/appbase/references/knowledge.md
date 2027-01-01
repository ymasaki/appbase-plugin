# テナント共通ナレッジベース（`appbase-kb.mjs`）

AppBase のテナント共通ナレッジベース（Markdown）を読み書き・同期する CLI。Node.js 20+ のみで動く。

## 認証

管理画面の左下の自分の名前から「アカウント」→「アクセストークン」→「ナレッジベースのトークン」で `abk_…` トークンを発行するか、ブラウザ承認フローでログインする。
資格情報は `~/.config/appbase/knowledge.json`（パーミッション `0600`）に保存される。トークンを会話に表示しない。

```sh
# ブラウザ承認でログイン（URL が表示されるのでブラウザで承認）
node "<skill>/scripts/appbase-kb.mjs" login <管理画面のURL> [--scope read|write] [--label "<端末名>"]

# 発行済みトークンを直接保存する場合
node "<skill>/scripts/appbase-kb.mjs" login <管理画面のURL> --token <abk_...>
```

## 主なコマンド

```sh
# 閲覧できるスペース一覧
node "<skill>/scripts/appbase-kb.mjs" spaces

# スペース配下の目次一覧（doc_id・パス・タイトル・サイズ・鮮度）
node "<skill>/scripts/appbase-kb.mjs" tree <space> [--prefix <prefix>] [--limit 50]

# タイトル・パス・要約・タグを検索。接続先が手元のサーバーのときは本文も検索する
node "<skill>/scripts/appbase-kb.mjs" search --q "<語>" [--space <space>] [--tag <tag>]

# 読み取り（256 KiB 超は自動で範囲 API を連結し SHA-256 を検証）
node "<skill>/scripts/appbase-kb.mjs" read <space>/<path> [--offset <bytes>] [--limit <bytes>]

# 作成・更新（最大 10 MiB。48 KiB 超は自動で 2 ステップ署名付きアップロード）
node "<skill>/scripts/appbase-kb.mjs" push <local-file.md> <space>/<path> [--message "<メモ>"] [--source "<一次情報元>"]

# 添付画像のアップロード（PNG / JPEG / WebP・最大 2 MiB。Markdown 埋め込み記法を出力）
node "<skill>/scripts/appbase-kb.mjs" upload-asset <image-file> <space>

# ローカルフォルダへの同期（未追跡ファイル・手元編集済み原稿を上書き保護）
node "<skill>/scripts/appbase-kb.mjs" pull <space[/prefix]> <local-dir>
```

## 安全規則

- `push` は `.appbase-kb.json` に記録された `doc_id` と `rev` を送信し、競合（409）時は強制上書きしない。
- `pull` は同期前に Unicode 正規化（NFC / NFD）および大小文字無視でパス衝突を検査し、衝突があれば最初の書き込み前に全体を停止する。
- 既存のローカルファイルを上書きするのは、`.appbase-kb.json` の `doc_id`・パス・`content_sha256` が現在の実ファイルと完全一致するときのみ。未追跡ファイルや手元で変更した原稿は保護対象として残す。
- 同期先ディレクトリ外を指す相対パス（`..`）やシンボリックリンクは書き込み前に拒否する。
