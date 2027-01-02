# AppBase の業務アプリを書く

> 読むとき: アプリの画面、処理、設定とテストを作るとき
> 種類: マスタ ・ 領域: アプリ開発 ・ 見直した日: 2026-12-18

処理は通常の TypeScript で書きます。画面の部品と道具は自由に選べます（[選び方と必要な設定](reference/frameworks.md)）。例として、自分のメモを保存する最小の処理を示します。

```ts
// server/index.ts
import type { Context } from "@appbase/sdk/server";

export const actions = {
  async saveMemo({ user, db }: Context, input: { text: string }) {
    if (typeof input?.text !== "string" || input.text.length > 1000) {
      throw Error("メモは1,000字以内で入力してください");
    }
    return db.transaction(async tx => {
      const table = tx.table<{ text: string }>("memo");
      const old = await table.get(user.id);
      const data = { text: input.text };
      return old ? table.update(old.id, data, old.revision) : table.create(data, user.id);
    });
  },
};
```

```ts
// ui/src/main.ts の保存処理
import { createClient } from "@appbase/sdk";

const client = createClient();
const saved = await client.call<{ revision: number }>("saveMemo", { text: "明日の予定" });
```

実行する人と共有された役割は AppBase が渡します。画面から渡された所有者や役割は信用せず、サーバーで入力、参照範囲、承認条件を確認します。同じ条件を使う処理は普通の関数にまとめ、各入口から呼びます。用途別の権限を AppBase がコードから読み取って検査することはありません。

検索条件と並び順は `app.json` に宣言し、サーバー関数で `query` を使います。行が増えるテーブルは、作る前に [DB の仕組みと読み方の設計](reference/database.md) で ID の付け方を決めます。DB は利用者で行を絞らないので、だれがどの行を読めるかは関数で確かめます（[アプリが守ること](reference/safety.md#appbase-が守ることアプリが守ること)）。

| ファイル | ここに書くもの |
| --- | --- |
| `app.json` | アプリ名、役割、画面、[機能の名前](reference/server.md#機能の名前)、定期実行、受信設定、接続先。秘密の値は書かない |
| `server/index.ts` | 公開する関数。共通処理は `server/` 内の別ファイルに分けてもよい |
| `ui/` | 表示と入力。`npm run build` で `ui/dist/` に書き出す。画面から業務データの操作を依頼するときは `client.call` を使う |
| `tests/*.js` | 仮の利用者からの呼び出し。正常系のほか、権限不足、他人の行、改変した引数も試す |
| `docs/app.md` | 業務の流れ、運用に必要な設定、許可する人、停止と再開の手順 | <!-- docs-ok: ひな形から作ったアプリの文書 -->

### 手順と詳しい仕様

1. 作業の目的と権限を確認し、必要な処理とテストを一緒に変更します。
2. `cd ui && npm run check` で型とビルドを確認します。アプリのテストは、開発用プラグインの `appbase.mjs test`（手元で実行）で実行し、公開の前に `appbase.mjs check` も通します。画面を試す場所はステージングが標準で、`appbase.mjs dev` で手元で動かすこともできます。リポジトリのエンジンを使うときは `appbase test` です。
3. テスト結果と画面を確認してから、指定された環境にだけ公開します。接続先の許可、秘密の登録、実行者の選択は管理画面で行います。

[実行とDB](reference/server.md)・[DBの設計と上限](reference/database.md)・[実行環境の約束とアプリが守ること](reference/safety.md)・[画面とテスト](reference/sdk.md)・[画面の部品と道具](reference/frameworks.md)・[外部接続](reference/connections.md)・[Webhook](reference/webhooks.md)・[AI から使うための説明](reference/ai.md)
