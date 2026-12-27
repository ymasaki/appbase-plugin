# 画面から呼ぶ

ひな形では `ui/src/main.ts` が最初の画面で、`ui/public/index.html` から `app.js` を読み込みます。別の画面を追加したら、`app.json` の `screens` に `{"id":"review","name":"承認"}` のように順番に列挙し、2番目以降は `ui/src/review/main.ts` と `ui/public/review/index.html` を作ります。ほかの部品や道具を使うときは [画面の部品と道具を選ぶ](frameworks.md) を見ます。

画面を共有されたメンバーはサーバーの公開関数を直接呼べます。画面でボタンを隠しても呼べるため、`ctx.user.roles`、`ctx.user.screens`、対象行の所有者などを関数内で確認します。

一覧とブラウザータブのアイコンには `app.json` に `"icon": "icon.svg"` のように指定します。パスは `ui/dist` からの相対パスで100文字以内、PNG または SVG、64 KiB までです。

```ts
import { createClient, AppBaseError } from "@appbase/sdk";

const client = createClient();
async function load() {
  const me = await client.me();
  try {
    const text = await client.call<string>("getMemo");
    return { me, text };
  } catch (e) {
    if (e instanceof AppBaseError && (e.status === 403 || e.status === 422)) throw Error(e.message || "この操作は許可されていません");
    throw e;
  }
}
```

`call` は [サーバーの actions](server.md) にある関数を1つだけ呼びます。送受信できるのは JSON にできる値です。型引数は受け取るデータの型です。引数と戻り値はサーバーで必要な項目に絞ります。利用者は画面を経由せず同じ関数を直接呼ぶこともできます。なお、アプリ自体が共有されていない場合は `AppBaseError` の `status` が 403、サーバー関数内で `throw Error(...)` した業務エラーや権限エラーは 422 で返ります。

- `client.me()` で本人と役割を取得します。表示の切り替えに使います。サーバー側でも役割と対象行の所有者を確認します。
- アプリを開ける人の一覧と管理画面の設定値は、画面から直接読めません。サーバー関数が `ctx.people`・`ctx.properties` で読み、画面に要る値だけを `call` の戻り値で返します（[サーバー関数](server.md)）。
- `client.notifications.list()` と `client.notifications.markRead([id])` で自分の通知を扱います。
- `client.files.upload(file)` でアップロードします。サーバーの `uploads.file` が許可したときだけ送れます（関数がなければ 403）。返った ID を `call` で渡し、サーバーで `await tx.attach(id)` と対象行への記録をまとめて確定します。`client.files.url(id)` の取得時はサーバーの `downloads.file` が閲覧を許可したときだけファイルを返します。

呼び出し中は二重送信を防ぎます。失敗したときは入力を残して原因と次の操作を示します。応答が届かなかった更新はすでに完了していることがあります。履歴を確認する前に繰り返し実行しません。

## アプリのテスト

`tests/` 直下の `.js` ごとに空のDBで実行します。`_` と `.` で始まる名前は読みません。各ファイルに `async function test({ call })` を1つ置き、期待と違うときは例外にします。仮のメンバーに渡す役割はアプリにあるものを指定します。複数画面を宣言したアプリでは `screen: "admin"` や `screens: ["browse", "admin"]` で共有画面を指定でき、省略時は先頭画面が使われます。`call` で呼べるのは `actions` のみで、実データや実際の外部送信は使いません（`fetch` を呼ぶ処理はテスト環境では送信されず失敗します）。

```js
async function test({ call }) {
  const a = { id: "alice", roles: ["member"] };
  const b = { id: "bob", roles: ["member"] };
  await call(a, "saveMemo", { text: "提出前", id: "bob" });
  if (await call(a, "getMemo") !== "提出前") throw Error("本人の取得");
  if (await call(b, "getMemo") !== "") throw Error("別の人に見えた");
}
```

拒否を試す場合は、成功した場合に必ずテストを失敗させます。例外の `status` を確認し、拒否された後にデータが変わっていないことも確かめます。外部のテストフレームワークや Node.js の import は使えません。

## 画面のプレビュー

開発用プラグインの `verify-ui` は、ローカルでビルドした画面をヘッドレスのブラウザーで開きます。初期表示で呼ぶサーバー関数の戻り値を `ui/src/preview.json` に用意します。関数名ごとに通常の表示と空の表示を試します。実際の個人情報や秘密は入れません。

```json
{
  "sample": { "getMemo": "会議資料を確認する" },
  "empty": { "getMemo": "" }
}
```

ここではサーバー関数は実行しません。サーバー関数と DB も動かして試すときは、ステージングに出します（手元で試すなら、開発用プラグインの `dev`）。初回の呼び出しが想定と違えば、画面の処理とサンプルを照らし合わせます。初期表示でデータを変更しないことはサーバー側のテストで確認してください。
