# 外部接続と送信予約

接続ごとに許可する HTTPS の宛先、許可パス（任意・ワイルドカード可）、メソッド、リダイレクト追従可否、利用できる役割を `app.json` の `connections` に書きます。

```json
[
  {
    "id": "stock",
    "name": "在庫サービス",
    "base_url": "https://inventory.example.com/v1",
    "paths": ["/items", "/orders", "/exports/*.zip", "/reports/**"],
    "follow_redirects": true,
    "methods": ["GET", "POST"],
    "roles": ["member"],
    "auth": { "header": "Authorization", "prefix": "Bearer ", "secret": "STOCK_TOKEN" }
  }
]
```

- `paths`（任意・1〜20 件・各 256 文字、空配列不可）を指定すると、一致するパスだけへ通信できます（`*` は 1 区切り内、`**` は複数区切りに一致）。省略時は `base_url` 配下すべてが対象です。`paths` を持つ接続の秘密は `base_url` と正規化済み `paths` の組に結び付くため、`paths` を変えた場合は管理画面で秘密を再設定します（指紋のない旧形式の秘密は `paths` あり接続では使えません）。
- `follow_redirects: true`（任意・`GET` 許可時のみ）を指定すると、`301`/`302`/`303`/`307`/`308` リダイレクトを最大 5 ホップまで追従します。各ホップ先も `app.json` に宣言し組織が許可した `GET` 接続・パスに一致する場合のみ進み、別接続へ移る際は元の認証情報をすべて剥離します（転送先 URL に送信済み秘密が含まれる場合は中止します）。

管理者が宛先を許可し（個別承認・URL パターンホワイトリスト・すべて許可方針）、環境ごとに秘密の値を管理画面から登録します。コードには秘密の名前だけを書きます。Webhook の受信用と外部送信用でキーを分け、公開後に同じキーの用途を変えた場合は新しい値を設定します。秘密の値は設定したときの送信先にだけ送られるので、接続の `base_url` や `paths` を変えて公開した場合も、管理画面で送信先を確かめて値を設定し直します。ただし `paths` を持たない接続では、この仕組みが入る前に設定した指紋なしの値は設定し直すまで `base_url` を変えても送られるため、送信先を限りたい値は管理画面で一度設定し直します。AppBase が送信時に認証情報を付けるので、アプリには秘密の値を渡しません。URL を入力から丸ごと受け取らず、固定の接続先に必要な引数だけを加えます。

```ts
async function lookup(code: string) {
  const url = "https://inventory.example.com/v1/items?q=" + encodeURIComponent(code);
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw Error("在庫を確認できませんでした");
  return response.json();
}
```

`fetch(url, { method, headers, body, connection })` を使います。既定は GET。本文は文字列または `Uint8Array` / `ArrayBuffer`（1 MiB まで）で、JSON を送るときは `JSON.stringify(data)` と `Content-Type: application/json` を指定します。複数の接続に該当する場合は `connection` に接続 ID を指定します。認証、Cookie、Host などのヘッダーや同じヘッダーの重複指定はできません。

URL のパスに書けるのは `A-Za-z0-9` と `-._~/:,=+@` だけです。`.`・`..` の区切り、`%` で符号化した文字、`//`、タブや改行を含む URL は送らずに拒否します（書いた URL と実際の送り先が変わらないようにするため）。利用者の入力をパスに入れるときは、この文字だけであることを先に確かめてください。クエリの値は `encodeURIComponent` で符号化できます。

返り値は `ok`、`status`、公開可能な `headers` を持ち、本文を `json()`・`text()`・`bytes()`・`arrayBuffer()` のいずれかで 1 回読めます。`gzip` / `deflate` 応答は上限内で自動展開されます。バイナリ応答に送信した秘密のバイト列が含まれていた場合は、破損や漏えいを防ぐため取得をエラーで中止します。1 MiB を超えるファイル（最大 25 MiB）を取得して保存する場合は、トランザクション外で `ctx.files.fetch(url, options)` を使います。

HTTP の 404 や 500 は応答として返るので、`response.ok` を確認します。接続失敗や応答途中の切断は `try/catch` で `TypeError` として扱えます。送信が相手に届いた可能性もあるので、書き込みを自動でやり直さないでください。許可先や役割の違反は AppBase が関数の実行を止めます。

## 更新に伴う送信

DBの処理中は即時送信できません。確定後に送る場合は同じ取引で予約します。`deferFetch` の本文は文字列または省略に限ります。バイナリを指定すると予約は作られず、同じ取引の更新も取り消されます。ファイルは取引の外で `fetch` を使ってその場で送信します。

```ts
return db.transaction(async tx => {
  const order = await tx.table("orders").create({ code, quantity });
  const sendId = await tx.deferFetch("https://inventory.example.com/v1/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": order.id },
    body: JSON.stringify({ id: order.id, code, quantity }),
  });
  return { id: order.id, sendId };
});
```

更新を取り消すと送信予約も消えます。戻るのは予約 ID です。実行者の役割や共有範囲、公開中のコードが送信までに変わると、送信は拒否されます。すでに確定した業務データは残ります。送信したか判断できないときは外部サービスで確認してから対応してください。
