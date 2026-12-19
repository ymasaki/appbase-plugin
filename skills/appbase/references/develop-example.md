# 例　自分のメモを保存する

初期状態のひな形には、本人の ID を使う次の関数がある。依頼された業務に合わせてこの例とテストを一緒に置き換える。

```ts
import type { Context } from "@appbase/sdk/server";

// The signed-in person comes from AppBase. A caller cannot choose another person's id.
export const actions = {
  async getMemo({ db, user }: Context) {
    const memo = await db.table<{ text: string }>("memo").get(user.id);
    return memo?.text ?? "";
  },

  async saveMemo({ db, user }: Context, { text }: { text: string }) {
    if (typeof text !== "string" || text.length > 1000) throw Error("メモは1,000字以内で入力してください");
    return db.transaction(async (tx) => {
      const memos = tx.table<{ text: string }>("memo");
      const current = await memos.get(user.id);
      if (current) await memos.update(user.id, { text }, current.revision);
      else await memos.create({ text }, user.id);
      return text;
    });
  },
};
```

画面側ではログイン中の人を SDK が識別する。入力はメモの本文だけでよい。

```ts
import { createClient } from "@appbase/sdk";
const app = createClient();

async function save(value: string) {
  await app.call("saveMemo", { text: value });
  return app.call<string>("getMemo");
}
```

`tests/example.js` で別のメンバーになり、書き込んだメモが読めないことを確かめる。

```js
async function test({ call }) {
  const me = { id: "alice", roles: ["member"] };
  const other = { id: "bob", roles: ["member"] };
  await call(me, "saveMemo", { text: "下書き", id: "bob" });
  if (await call(me, "getMemo") !== "下書き") throw Error("自分のメモを読める");
  if (await call(other, "getMemo") !== "") throw Error("他の人には見えない");
  await call(me, "saveMemo", { text: "確定" });
  if (await call(me, "getMemo") !== "確定") throw Error("編集を保存できる");
}
```

申請を承認する場合は、承認者の役割、申請の現在の状態、自己承認の可否もサーバーで確かめる。申請者から渡された行を丸ごと上書きせず、許可した項目だけを更新する。
