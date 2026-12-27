# 画面の部品と道具を選ぶ

画面は、ブラウザーで動くものなら好きな部品と道具で作れます。ひな形は部品を使わない TypeScript です。React や Vue を使うなら `ui/` に足し、使わない部品は入れません。

## 守ること

1. `ui/` で `npm run build` を実行すると、`ui/dist/` に全画面の `index.html` と、`app.json` の `icon` のファイルができる。`check` があれば、公開の前の検査と `stage` はそちらを実行するので、型の検査に続けて `build` を呼ぶ。
2. 最初の画面は `ui/dist/index.html`、2番目以降は `ui/dist/<画面のID>/index.html`。
3. ファイルの参照は相対パスにする。Vite なら `base: './'`。
4. `ui/package-lock.json` を残す。公開のときに、開発用も含む全パッケージを脆弱性の公開データベースと照合する。
5. `esbuild` を `devDependencies` に残す。サーバー関数の検査とテストが使う。Vite を足すときは Vite が求める範囲の版にする。
6. `ui/vendor/appbase-sdk` は AppBase が置くので書き換えない。名前が `.` で始まるファイルは公開時に送られず、`pull` でも戻らない。

`stage` は、送る内容だけを空のフォルダに置き、`package-lock.json` どおりに部品を入れてビルドします。そこでできた画面と `ui/` の元ソースを一緒に送ります。手元の `ui/node_modules` と `ui/dist/` は使いません。使えるコマンドは Node・npm・OS の基本のものと、`package-lock.json` の部品だけです。`ui/node_modules` に直接入れた部品、PC に別に入れたコマンド（`npm install -g` など）、アプリのフォルダの外のファイル、導入時の処理（install scripts）が要る部品に頼ると、公開の前に止まります。名前が `.` で始まる設定ファイルも使わないので、画面に要る値は通常のファイルに書きます（秘密の値は画面に入れません）。

1ファイル 3 MiB、それぞれ1,000件、全体で約 11 MiB までです。

## 画面の保護で止まるもの

公開した画面では、次のものをブラウザーが止めます。設定で緩めることはできません。

- 外部のサイトから読み込む JavaScript、CSS、フォント、画像。部品は npm で入れてビルドに含める。
- HTML に直接書いた `<script>` と `onclick="…"`、`eval`。
- 文字列を HTML として差し込む処理（`innerHTML` など）。部品が内部で使う場合も止まる。

3つ目のため、Vue と Svelte には次の設定が要ります。設定しないと、手元の開発用サーバーでは動いても、公開した画面が真っ白になることがあります。

| 部品 | 設定 | 確かめた版（2026-12-26） |
| --- | --- | --- |
| なし、React | 追加の設定は不要 | React 19.3.1・Vite 8.4.6 |
| Vue | 下の `define` と `hoistStatic: false`。`v-html` は使わない | Vue 3.5.48・Vite 8.4.6 |
| Svelte | 下の `define` と `fragments: 'tree'`。`{@html}` は使わない | Svelte 5.63.0・Vite 8.4.6 |

```js
// ui/vite.config.js（Vue）
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  base: './',
  define: { 'window.trustedTypes': 'undefined' },
  plugins: [vue({ template: { compilerOptions: { hoistStatic: false } } })],
});
```

```js
// ui/vite.config.js（Svelte）
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
  base: './',
  define: { 'window.trustedTypes': 'undefined', 'globalThis.window.trustedTypes': 'undefined' },
  plugins: [svelte({ compilerOptions: { fragments: 'tree' } })],
});
```

表にない部品は、最初に小さな画面を作り、ビルドしてから `verify-ui` で確かめます。`verify-ui` は公開後と同じ保護をかけて開くので、止まるものはここでわかります。「TrustedHTML」のエラーが出て、設定でも避けられない部品は使えません。

## Vite に切り替える

1. `ui/` で `npm install -D vite` と、使う部品のプラグインを入れる。
2. `ui/public/index.html` を `ui/index.html` に移し、`<script type="module" src="./src/main.ts"></script>` のように元のファイルを指す。
3. `ui/vite.config.js` を書き、`package.json` の `build` を `vite build` に変える。`ui/build.mjs` は消す。
4. アイコンは `ui/public/` に置いたままでよい。画面が複数あるときは、各画面の HTML を Vite の入力に並べる。
