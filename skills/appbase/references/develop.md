# AppBase アプリの作り方

正本は AppSpec の説明（このスキルの `assets/spec-README.md`。`appbase.mjs new` で作ったアプリでは `AGENTS.md` の末尾に同じ内容が入っている）と、
クラウドの検査（`appbase.mjs check`）。この資料は設計の順番と落とし穴をまとめたもので、食い違ったら正本と検査の結果に従う。
未知のキーは検証で拒否されるので、ここにないキーを推測で書かない。

## 設計の順番

1. **役割（roles）** を決める: `spec/app.yaml` の `roles`。例: `member`（社員）、`manager`（部長）。
   誰がどの役割かはアプリではなく、管理画面の「共有」で環境ごとに決める。
2. **データ（entities）** を 1 種類 1 ファイルで書く: 項目、必須、上限、選択肢、作成者（`owner_field`）。
3. **状態と業務操作（states / commands）**: 「下書き → 申請中 → 承認済み」のような流れは `states` と commands で宣言する。
   状態と `editable: false` の項目は commands からしか変わらない。
4. **権限（permissions / allow）**: 読む・作る・直すを役割ごとに。`rows: own` で自分の分だけ、`states` で直せる状態を絞る。
5. **画面**: SDK でデータを読み書きし、commands を呼ぶボタンを置く。

## 例（経費申請）

```yaml
# spec/entities/expense.yaml
id: expense
name: 経費申請
owner_field: applicant          # 作成者が自動で入る user 項目（editable: false 必須）
fields:
  - {id: title, name: 件名, type: text, required: true, max_length: 100}
  - {id: amount, name: 金額, type: number, required: true, min: 1}
  - {id: category, name: 区分, type: select, required: true, options: [交通費, 会議費, その他]}
  - {id: applicant, name: 申請者, type: user, editable: false}
  - {id: approver, name: 承認者, type: user, editable: false}
  - {id: decided_on, name: 判断日, type: date, editable: false}
states:
  initial: draft
  values:
    - {id: draft, name: 下書き}
    - {id: submitted, name: 申請中}
    - {id: approved, name: 承認済み}
permissions:
  read:
    - {role: member, rows: own}
    - {role: manager}
  create:
    - {role: member}
  update:
    - {role: member, rows: own, states: [draft]}
```

```yaml
# spec/commands/approve_expense.yaml
id: approveExpense              # camelCase。画面から execute("approveExpense", ...) で呼ぶ
name: 承認する
entity: expense
allow:
  - {role: manager}
from: [submitted]
to: approved
requires:
  - {field: applicant, op: ne, value: $user, message: 自分の申請は承認できません}
set:
  - {field: approver, value: $user}
  - {field: decided_on, value: $now}
```

- 項目の型: `text` `number` `boolean` `date` `select` `user`。予約 ID: `id` `state` `revision` `created_at` `updated_at`。
- commands の `input` で利用者から値を受け取れる（`user` 型は不可）。`requires` の `field` に `$input.<id>` や `state` も使える。
- 「本人は承認できない」のような規則は画面ではなく `requires` で強制する。

## SDK（`@appbase/sdk`）

```ts
import { createClient, AppBaseError, type Me } from "@appbase/sdk";
const client = createClient();

const me = await client.me();                 // {user, name, roles, app: {id, name, env}}
const people = await client.users();          // この環境を開ける人

type Expense = { title: string; amount: number; state?: string };
const rows = await client.collection<Expense>("expense")
  .where("amount", "gte", 5000).orderBy("created_at", "desc").limit(100).findMany();
const created = await client.collection<Expense>("expense").create({ title, amount });
await client.collection<Expense>("expense").update(id, { title }, row.revision); // 版の確認つき
const history = await client.collection("expense").history(id);

await client.commands.execute("approveExpense", { recordId: row.id, expectedRevision: row.revision });
await client.commands.execute("rejectExpense", { recordId: row.id, input: { reason } });

const notice = await client.properties.get("notice_text");  // 管理画面で入れる設定値（誰でも読める。秘密は入れない）
```

- 演算子: `eq` `ne` `gt` `gte` `lt` `lte`（数値・日付）、`contains`（文字）。一覧は最大 500 件。
- 失敗は `AppBaseError`（`status`・`code`・`details`）。権限不足・入力の誤り・版の競合（他の人が先に直した）を、利用者にわかる日本語で出す。
  版の競合は「最新を読み直してからもう一度」と案内する。
- テナント・アプリ・環境の ID を画面から渡す API はない（ホスト名でサーバーが決める）。

### 外部サービス

AppSpec には外部連携（`integrations`）とコネクタ（`connectors`、Google カレンダー・スプレッドシート）の宣言があるが、
**クラウドではまだ動かない**（API が 404 を返す）。このスキルで作るアプリでは使わない。ブラウザから外部への直接 `fetch` も CSP で止まる。

## 画面

- 入口は `ui/src/main.tsx`、HTML と CSS は `ui/public/`。ビルドは esbuild（`ui/build.mjs`）で `ui/dist/` に出る。
- React 19 と SDK だけで書く。UI ライブラリ・アイコンパッケージ・Web フォントの追加はしない（依存を足せない。外部の読み込みは CSP で止まる）。
- 環境がステージングのときは `me.app.env` で目印を出す（ひな形に入っている）。
- 文言は平易な日本語。読み込み中・空の一覧・エラーの表示を用意する。
- ログイン・ログアウトの画面は作らない（プラットフォームが持つ。ログアウトは `client.logout()`）。

### ブラウザの安全の約束（プラットフォームが強制する。緩める方法はない）

- 利用者のデータは React の子要素（テキスト）か `textContent` で表示する。`dangerouslySetInnerHTML`・`innerHTML`・
  `insertAdjacentHTML`・`document.write`・`eval` / `new Function`・動的な `<script>` は使わない（Trusted Types で止まる）。
- 外部のスクリプト・iframe・Worker・Service Worker は使えない。
- リンクはアプリ内の相対パスにする。利用者の入力をそのまま URL にしない（`javascript:` など）。

## データの互換（公開時に検査される）

公開（stage / promote）のとき、新しい定義と環境の実データを照らし合わせ、次は拒否される:

- 値のある項目の削除・型の変更
- 使われている選択肢・状態の削除
- 値の入っていない行がある項目を必須にすること

項目・データ型・状態・選択肢の **追加** は安全。項目の名前（`name`）は変えてよいが、ID は変えない。
いらなくなった項目は消さずに画面で使わなくする。

## クラウドに出すアプリの追加の制限

- 外部連携・コネクタ・旧 secrets は使えない（404）。
- リクエスト本文 64 KiB、1 レコード 64 KiB、画面のファイル 1 つ 3 MiB、成果物全体 16 MiB・1000 ファイル、AppSpec 256 KiB。超えると拒否される。
- 予定の計算と `$now` は日本時間。
- 管理画面の定期実行（トリガー）は 1 回 500 件・45 秒まで。

## 仕上げの確認

```sh
node "<skill>/scripts/appbase.mjs" check <アプリのフォルダ>   # クラウドで spec を検査 → cd ui && npm run check（型チェックとビルド）
```

- `spec の検査に合格しました` が出て、型エラーがなく、`ui/dist/index.html` と `ui/dist/app.js` ができれば合格。
- 動作はステージングに出して、役割ごとに実際に操作して確かめる（[deploy.md](deploy.md)）。役割の違う人の確認は、管理画面の「共有」でその人を足して頼む。
