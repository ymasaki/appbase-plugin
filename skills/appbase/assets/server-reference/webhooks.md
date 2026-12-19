# Webhook を受ける

受信口の ID と署名方式を `app.json` の `webhooks` に書きます。以下は HMAC-SHA256 で署名されたメッセージを受ける例です。

```json
[
  {
    "id": "message_received",
    "name": "メッセージの受信",
    "signature": {
      "header": "X-Event-Signature",
      "secret": "INBOX_SIGNATURE_KEY",
      "base64_key": true,
      "encoding": "base64"
    },
    "delivery": "webhook_event.message_id"
  }
]
```

管理画面で受信専用の秘密を登録し、実行するメンバーを選んで有効にします。送信に使う認証情報とは分けます。同じキーを以前の公開で送信用に使っていた場合も、受信には新しい値を設定します。AppBase が表示する受信用 URL を送信元の管理画面に登録します。署名と配信 ID の検証は AppBase が行います。再配信で同じ ID を受け取っても、確定済みの業務更新を繰り返しません。

```ts
import type { Context } from "@appbase/sdk/server";

export const webhooks = {
  async message_received({ user, db }: Context, body: {
    webhook_event?: { message_id?: string; body?: string };
  }) {
    if (!user.roles.includes("member")) throw Error("実行者の権限を確認してください");
    const event = body?.webhook_event;
    if (!event || typeof event.body !== "string") throw Error("本文がありません");
    await db.table("inbox").create({ message: event.body, externalId: event.message_id });
  },
};
```

関数名を受信口の ID に合わせます。第2引数は検証済みの JSON 本文です。業務上の入力検証は関数で行います。受付記録、更新、`db.deferFetch` の予約を一緒に確定するため、この中でさらに `db.transaction` や即時の `fetch` は使えません。例外の場合はすべて取り消されます。

サーバーコードや受信条件の変更後は、実行者と受信内容を確認して管理画面で再び有効にします。画面から Webhook 関数を直接呼び出すことはできません。
