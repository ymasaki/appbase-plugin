# サーバーでの実行とDB

公開時に `server/index.ts` と依存するコードを esbuild が JavaScript にまとめます。クラウドにソースを預ける場合はクラウドのビルダー、手元からビルド済みの成果物を公開する場合は手元で行います。業務処理のたびに型チェックや変換はしません。

クラウドでは画面と Webhook を受ける Lambda、定期実行・管理画面トリガーを担当する専用 Lambda の中で AppBase が QuickJS を呼びます。ローカルでは同じエンジンを使います。呼び出すたびに WebAssembly のメモリと JavaScript の実行環境を作り直します。前回の変数は残りません。上限は画面・Webhook・読み取り等が1回20秒、定期実行・管理画面トリガーが1回6分です。DB・通信の待ち時間も含みます。

標準の配列、オブジェクト、正規表現、日付、JSON、Promise、async/await、および `TextEncoder`・`TextDecoder`（UTF-8）・`atob`・`btoa`・`URL`・`URLSearchParams` を使えます。OS のファイルや環境変数、Node.js の組み込みモジュール、DOM、タイマーは使えません。すべての非同期処理を `await` します。ファイルをまたぐ関数は静的に import します。

## 入口の選び方

`server/index.ts` から以下の名前でオブジェクトを export します。関数の第1引数は `Context`、第2引数は JSON で表せる値です。呼出元ごとに使える入口が決まっています。

| 名前 | 呼ばれるとき | 第2引数 |
| --- | --- | --- |
| `actions` | 画面の `client.call("saveMemo", data)` | 画面の引数。省略時は null |
| `triggers` | 管理者が登録した手動・定期トリガー | 登録時の入力オブジェクト |
| `schedules` | `app.json` の定期実行 | `{ runId, kind, cursor }` |
| `webhooks` | 署名を検証した受信 | [受信した JSON 本文](webhooks.md) |
| `reads` | 管理者が承認した外部読み取り・MCP | 外部からの引数。DB は読み取り専用、外部送信不可 |
| `uploads.file` | 画面からのファイル送信のたび（開始前） | `{ name, size, type }`。読み取り専用で利用者の権限と種類・大きさを確認し、許可なら true を返す。この関数がないアプリは画面からファイルを受け取らない |
| `downloads.file` | ファイル取得のたび | `{ id }`。読み取り専用で利用者の権限を確認し、許可なら true を返す |
| `reports` | 帳票の生成が完了したとき | 生成結果。完了処理と更新が一緒に確定する |

### 機能の名前

`actions` と `reads` の関数には、`app.json` の `features` で業務の言葉の名前を付けます。管理画面の「利用状況」は関数名の代わりにこの名前で「だれが何をどれだけ使っているか」を示します。

```json
{
  "features": [
    { "function": "submitOrder", "name": "注文を確定する", "description": "入力した注文を倉庫へ回す", "group": "受注する",
      "effect": "final", "hint": "先に listOrders で内容を確かめ、その id を渡す",
      "input": { "type": "object", "required": ["id"], "properties": { "id": { "type": "string", "title": "注文の id" } } } },
    { "function": "listOrders", "name": "注文を見る", "description": "注文の一覧と出荷の状況を確かめる", "group": "確認する",
      "effect": "read", "input": { "type": "object" } }
  ]
}
```

- `name` は利用者がすることを「〜を〜する」の形で書きます（40文字まで）。関数名や英語の処理名にしません。
- `description` は何のために使うかを1文で書きます（省略可、100文字まで）。`group` は目的のまとまりで、同じ言葉を書いた機能が並びます（省略可、20文字まで）。1つのアプリで2〜5種類にします。
- `actions` と `reads` の関数には、必ず名前を付けます。関数を足す・消す・名前を変えるときは `features` も一緒に直します。名前のない関数や、もうない関数の名前があると、`test` と `check` がその関数名を示して失敗し、本番へ出せません（テストのあるアプリ）。

`effect`・`hint`・`input` と、アプリの `guide` は、社員の AI に向けた説明です。[AI から使うための説明](ai.md) に従って必ず書きます。

`app.json` の最小例です。定期実行を使わない場合は `schedules` を省けます。

```json
{
  "id": "orders",
  "name": "受注管理",
  "roles": [{ "id": "member", "name": "担当者" }],
  "schedules": [{ "id": "daily", "name": "朝の集計", "every": { "time": "09:00" } }]
}
```

```ts
import type { Context } from "@appbase/sdk/server";

export const schedules = {
  async daily({ user, db }: Context, { runId }: { runId: string }) {
    if (!user.roles.includes("member")) throw Error("担当者を選んでください");
    const rows = await db.table<{ amount: number }>("orders").list({ limit: 100 });
    await db.table("reports").create({ count: rows.length, by: user.id }, runId);
    return { log: "先頭100件までを集計しました" };
  },
};
```

定期ジョブの起動時刻は日本時間です。関数内の `Date` は UTC で動きます。日本の日付は `new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10)` のように求めます。毎時15分なら `{"minute":15}`。管理画面で実行するメンバーを選びます。処理を分割するときは `{ continue: "次の位置" }` を返し、次回の `cursor` から再開します。ログには秘密や個人情報を含めません。

## 行と更新

`ctx.db.table<T>("orders")` でテーブルを扱います。各行に目的に合った JSON の項目を保存できます。型 `T` は開発時の助けです。実行時に受け取る値の検証は関数内で行います。組織、アプリ、環境は実行側で固定されます。

- `get(id)` は1件か null を返します。`list({ after, limit })` は ID 順に最大500件、既定100件を返します。続きは末尾の ID を `after` に渡します。よく使う絞り込みや並び順は次の `query` で指定できます。 詳しくは [DB の仕組みと読み方の設計](database.md) を参照してください。
- 互いに依存しない読み取りは `await Promise.all(ids.map(id => ctx.db.table("orders").get(id)))` のように並べます。続けて並んだ読み取りは1つの取引にまとめて読むので、1件ずつ `await` するより DB との往復が減ります。間に書き込みがあると、そこで分かれます。
- 1行の業務データは JSON で64 KiB 以内です。関数から渡すメッセージと一覧の上限はそれぞれ3 MiB です。大きな行が並ぶときは `limit` を減らしてページを分けます。
- `create(data, id?)` は新しい行を返します。ID は省略時に自動生成します。指定する場合は英数字で始まる64字以内の英数字と `_`、`.`、`-` を使います。
- `update(id, patch, revision?)` は指定した項目を更新し、新しい行を返します。`delete(id, revision?)` は行を一覧と取得の対象から外します。削除した ID は再利用できません。
- `id`、`revision`、`created_at`、`updated_at` は AppBase が管理します。読み込んだ `revision` を更新と削除に渡すと、他の人が先に変更したときに処理を止められます。`history(id)` で更新者、処理名、日時、改訂番号を確認できます。
- テーブル名は英小文字で始まる英数字と `_` の64字以内です。例として `orderLines` が使えます。

## 条件と並び順を決めて一覧を読む

繰り返し使う一覧は、 `app.json` のトップレベルに `indexes` を追加します。次は「状態別に金額順」と「本人の申請を作成日時順」の例です。

```json
{
  "indexes": [
    { "table": "expenses", "name": "approval", "equals": "status", "order": "amount" },
    { "table": "expenses", "name": "mine", "equals": "owner", "order": "created_at" }
  ]
}
```

```ts
// server/index.ts の関数内。after は初回は省略し、次回は前回の next を渡す
const expenses = db.table<{ status: string; amount: number; owner: string }>("expenses");
if (!expenses.query) throw new Error("この実行環境は検索に対応していません");
const page = await expenses.query("mine", {
  eq: user.id, direction: "desc", limit: 20, after
});
return page;
```

- `page.rows` は本体の行です。件数表示には `rows.length` を使い、`hasMore` が true のときだけ次を読みます。最後の `next` は null です。総件数は返しません。継続位置は同じ条件と並び順で使い、条件を変えたら先頭に戻します。ページ間の変更で重複や抜けが起こり得ます。
- 承認権限を確認した後の `expenses.query("approval", { eq: "submitted", gte: 1000, lt: 5000, direction: "desc" })` は、申請中で1,000以上5,000未満を金額の高い順に返します。既定は昇順 `asc`、同値は行IDも同方向に並べます。1回1〜40件、既定40件です。
- `equals` を宣言すると `eq` に文字列が必須です。UTF-8で1〜64バイト、NULを含まず、大文字小文字も完全一致です。全行を対象にする並びでは両方省きます。`order` は JavaScript の安全な整数の項目か、自動で付く `created_at` です。任意の下限 `gte` と上限 `lt` は同じ型で指定します。日時は `2026-01-01T00:00:00.000Z` のようにUTCでミリ秒まで書きます。
- 1テーブルに名前の異なる定義を4件、アプリ全体で40件まで宣言できます。名前と項目名は小文字の英字で始まる半角英数字と `_` で64文字までです。各行に宣言した全項目が必要です。更新、一括取り込み、削除、復元も本体と一緒に反映します。型や長さが違うと保存に失敗します。公開後も設定を変えて再公開できます。
- 組織内の閲覧権限はサーバー関数で確認します。本人用の条件は実行者から決め、入力で他人に切り替えられないようにします。続きの値にも行IDと並び順の情報が入るため、閲覧を許した人だけに返します。部分一致、任意の組み合わせ、ページ番号による移動には対応しません。

### 公開後に検索を追加・変更するとき

既存の行がある場合、定期実行で40行ずつ登録します。定義を変えなかった検索はそのまま使えます。以前のビルドに戻す場合も同じです。取り外した検索は使えなくなり、検索用の行は順次削除されます。

- `index_building`（HTTP 503）が返ったら「検索を準備中」と表示し、時間を置いて再試行します。部分的な結果や空の一覧は返しません。
- `index_data_invalid` が返ったら、既存の行に必要な項目がそろい、型や長さが合っているか確かめます。該当する行を訂正または削除すると、次の確認で登録を再開します。準備中は、以前から不足していた項目や形式が合わなかった値をそのままにして、メモなどの別の項目を編集できます。新しく不適合な値を保存することはできません。

## まとめて確定する

通常は書き込み1回ごとに確定します。複数の変更を同時に確定したいときは `db.transaction(async tx => { ... })` の中で `tx.table(...)` を使います。途中の失敗はその範囲の変更を取り消します。手元の SQLite ではその間ほかの書き込みが待つので、時間のかかる計算は先に済ませます。処理を入れ子にはできません。コールバック内では `tx` を使い、`tx` やそこから取得したテーブルを外に持ち出さないでください。個数や予算の上限を守る操作同士は、同じ残数の行を読み、同じ取引の中でその行を更新します。

取引の中の書き込みは、確定までに表ごとにまとめて送られます。`for` で1件ずつ `await` しても、`Promise.all` で並べても同じです。数百件を変えるときは、変える行を同じ取引の中で `list`・`query` か、`Promise.all` で並べた `get` で先に読みます。1件ずつ読むと、読む回数だけ時間がかかります。すでに使われている ID で `create` したときの競合は、その呼び出しではなく、次の読み取りか確定で返ることがあります。

```ts
return db.transaction(async tx => {
  const stock = tx.table<{ left: number }>("stock");
  const item = await stock.get(itemId);
  if (!item || item.left < 1) throw Error("在庫がありません");
  await stock.update(item.id, { left: item.left - 1 }, item.revision);
  return tx.table("orders").create({ itemId, owner: user.id });
});
```

`await tx.notify({ roles: ["manager"], title: "申請が届きました" })` で、指定した役割の人への通知を同時に予約できます。画面から操作した本人は宛先から外れます。`tx.generate({ kind, design, data, fileName, then })` で CSV や PDF の作成を予約します。`then` は `reports` の関数名です。外部への送信は [送信予約](connections.md) を使います。更新結果が不明なときは、保存済みの内容と履歴を調べてから再操作します。

## ファイルストレージ・ZIP・変換・環境設定値

`ctx.files` でアプリ環境のファイルストレージを直接扱えます（S3/DB I/O を伴うため `db.transaction` の外で呼びます。`webhooks`・`reports` は開始時からトランザクションを保持するため利用できず、`reads`/`downloads` では参照系のみ利用可能）。対応種別は PDF・PNG・JPEG・WebP・CSV・XLSX・PPTX・ZIP・テキスト・JSON・XML・汎用バイナリ（最大 25 MiB）です。ブラウザからのアップロードは MIME 型で判定します。サーバーで保存するときは HTML・SVG・JavaScript の MIME 型と保存先の拡張子を拒否します。

- `ctx.files.fetch(url, options?)`: 許可済み接続先から外部ファイル（最大 25 MiB、タイムアウト最大 60 秒かつ関数残り期限内）を直接ストレージへ保存し、`{ status, ok, headers, file }` を返します。
- `ctx.files.save({ name, type?, data })`: 文字列・`Uint8Array`・`ArrayBuffer`（1 回 1.5 MiB まで）を保存します。
- `ctx.files.meta(id)`・`ctx.files.list({ after?, limit? })`: メタ情報取得・ID 順一覧（最大 100 件/回）。
- `ctx.files.read(id, { offset?, length? })`・`ctx.files.readText(id, { encoding?, offset?, length? })`: 1 回最大 1.5 MiB を読み出します（`encoding` は `utf-8` / `shift_jis` / `cp932` / `euc-jp` / `iso-2022-jp` 等）。ISO-2022-JP はファイル全体の一括読取のみ対応します。ほかの文字コードでも部分読取は文字境界に合わせてください。`readText` は `offset` または `length` を指定した場合に限り、変換エラーを検出すると停止します。大きな UTF-8 ファイルはループの前に `const decoder = new TextDecoder("utf-8")` を作り、`files.read` で得た各チャンクの `decoder.decode(chunk, { stream: true })` の結果を順に連結し、最後に `decoder.decode()` の結果も加えます。
- `ctx.files.delete(id)`: 添付済みファイルを削除します。新規参照とダウンロード発行は即座に止まります（クラウドではファイル作成から 600 秒経過後に既存 Worker がバージョニング有効な S3 へ削除マーカーを追加し、DB 行削除と容量返却を非同期で行います。S3 の旧バージョンはバケットの保持期間中残り、発行済みの署名付き GET URL も最長 60 秒有効な場合があります）。
- `ctx.files.listZip(id)`・`readZipEntry(id, path)`・`readZipEntryText(id, path, encoding?)`・`extractZip(id, { paths?, maxEntries? })`・`zip({ name, entries })`: ホスト側で ZIP を安全に展開・作成します（最大 500 件、展開合計 100 MiB、単体 25 MiB。暗号化・シンボリックリンク・`..` 等の不正パスは拒否）。HTML・SVG・JavaScript の拡張子制限は展開先の保存名に適用します。ZIP 内の項目を一覧表示、読み取り、作成するときは拡張子による制限はありません。
- `ctx.util`: `decodeText` / `encodeText` / `gzip` / `gunzip`（連結 gzip 対応） / `sha256` / `hmacSha256` / `uuid` / `parseCsv`（1 回 1.5 MiB まで・出力サイズ上限あり）。
- `ctx.properties`: `get(key)` / `getAll()` で管理画面に登録した環境設定値を読み取れます。利用者は設定値を直接読めないので、画面に出す値だけを関数の戻り値に入れます。`getAll()` の結果をそのまま返さないでください。API キーやパスワードは設定値ではなく[接続](connections.md)の秘密の値に入れます。
- `ctx.people`: アプリを開ける人を読みます。`get(id)`（開けない人は `null`）、`all()`、`list({ after?, limit? })`（1 回 100 人まで、`{ people, next }`）、`attributes()`（部署などの属性のキーと表示名）です。1 人は `{ id, name, roles, attributes }`。社外から招待されたゲストが呼んだときは `attributes` が空です。`db.transaction` の外で呼びます。関数の戻り値は、その関数を呼べる人全員が読めます。`all()` の結果をそのまま返さず、画面に要る人の名前だけに絞ってください。

ブラウザからの送信は `uploads.file` が true を返したときだけ始まります。`throw Error("PDFだけ送れます")` とすると、その文が画面の `AppBaseError` の `details` に届きます。種類は送信側の申告なので、保存するときに `tx.attach` の結果の `type`・`size` も確かめてください。

ブラウザからのダウンロード（`GET /api/files/{id}`）は引き続き `downloads.file` の認可が必要です。ローカルは `Content-Disposition: attachment`・`X-Content-Type-Options: nosniff`・`Cache-Control: no-store` を返し、クラウドは中間応答（303 リダイレクト）に `X-Content-Type-Options: nosniff`・`Cache-Control: no-store` を、最終の S3 署名付き GET 応答に `Content-Disposition: attachment`・`Cache-Control: no-store` を付与します（XML 系は `application/octet-stream` で配信。S3 署名付き GET の仕様上、最終 S3 応答には `X-Content-Type-Options` は付きません）。

## 定期実行からナレッジに書き出す

管理者がスペースでアプリ、環境、定期実行 ID、書き出せるパスの先頭を許可し、実行メンバーにも書き込み権限があるときに使えます。別の保存先へ書き出すので DB トランザクションの外で呼びます。同じ内容の再送時は改訂が増えません。

```ts
import type { ScheduleContext } from "@appbase/sdk/server";

export const schedules = {
  async nightly({ knowledge }: ScheduleContext) {
    const result = await knowledge.write({
      space: "ops", path: "reports/summary.md", content: "# 集計結果\n\n本日の未処理はありません。",
      message: "日次集計",
    });
    return { revision: result.revision, unchanged: result.unchanged };
  },
};
```

## ログを残して調べる

サーバー関数で `console.debug`・`log`・`info`・`warn`・`error` を使うと、1回の呼び出しごとに1件のログとして残る。失敗した呼び出しは、`console` を使わなくても残る。

```ts
console.info('締めを始めます', { month: input.month });
console.warn('金額が0の申請があります', row.id);
```

- 読む場所は3つ。公開したアプリは管理画面の「ログ」か `appbase.mjs logs <アプリID>`、手元は `dev` を動かしている端末。`test` で落ちたファイルのログも表示される。
- 残るのは書いた文字と、関数名・時間・失敗の理由だけ。入力や戻り値は自動では残らない。**パスワード・トークン・個人情報を書かない**。
- 1行16 KiB、1回の呼び出しで1,000行・合計256 KiB まで。30日で消える。1日に残せるのは会社全体で 300 MiB、アプリの環境ごとに 150 MiB までで、超えた分は翌日0時まで残らない（関数はそのまま動く）。
- 画面（ブラウザ）の `console` は残らない。
