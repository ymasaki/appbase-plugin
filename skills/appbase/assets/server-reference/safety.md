# 実行環境の約束とアプリが守ること

アプリのコードが動く環境で何が使えるか、AppBase がどこまでを守り、どこからをアプリの関数が確かめるかをまとめます。DB の仕組みと上限は [DB の仕組みと読み方の設計](database.md)、関数ごとの書き方は [実行とDB](server.md) にあります。

## 実行環境の約束

アプリのコードは、呼び出しのたびに新しく作る小さな JavaScript の環境で動きます。

- 使えるのは、標準の JavaScript（`TextEncoder`/`TextDecoder`/`atob`/`btoa`/`URL`/`URLSearchParams` を含む）と、AppBase が渡す機能（`db`、`fetch`、`files`、`util`、`properties`、通知、帳票など）だけです。
- OS のローカルファイル、環境変数、Node.js のモジュール、タイマー、未宣言の宛先への通信は使えません。`fetch` と `files.fetch` は `app.json` に書き、組織が許可した宛先とパスだけに届きます（[外部接続](connections.md)）。
- 秘密の値はコードから見えません。外部サービスの認証情報は、送信のときに AppBase が付けます。コードやテーブルに秘密を書かないでください。
- 変数は次の呼び出しに残りません。覚えておきたい値は DB に保存します。
- メモリは1回の実行で64 MiB、時間は DB と通信の待ちを含めて画面・Webhook 等は20秒、定期実行・トリガーは6分です。超えると打ち切り、確定していない変更は取り消します。大きな一覧を全部配列にためず、ページごとに処理します。

## AppBase が守ること、アプリが守ること

| だれが | 守ること |
| --- | --- |
| AppBase | 別の会社・別のアプリ・別の環境の行に届かないこと。ログインと共有の確認。`ctx.user` が本人であること。外部送信の宛先と認証。時間とメモリの上限 |
| アプリ | そのアプリの中で、だれがどの行を読めて、変えられるか |

DB は利用者で行を絞りません。どの関数からも、そのアプリの全部の行に届きます。「本人の行だけ」「承認者だけ」といった条件は、関数の中で確かめたものだけが守られます。

- 各関数の最初に、役割と、対象の行が本人のものかを確かめます。画面でボタンを隠しても守りにはなりません。
- 入力は、型・長さ・形式を確かめてから使います。画面を通さずに直接呼ばれることがあります。
- 渡された行 ID をそのまま信じません。読んだ行の持ち主や状態を見てから、返す・変えるを決めます。
- `update` に入力をそのまま渡しません。変えてよい項目だけを選びます。
- 行を丸ごと返さず、その人に見せてよい項目だけを返します。
- 利用者の入力から、正規表現やコードを組み立てません。処理が止まらなくなったり、想定しない動きをしたりする原因になります。
- テストでは、正常な操作のほかに、他人の行、権限のない役割、書き換えた引数を試します（[画面とテスト](sdk.md)）。

```ts
export const actions = {
  async approve({ user, db }: Context, input: { id: string }) {
    if (!user.roles.includes("manager")) throw Error("承認の権限がありません");
    if (typeof input?.id !== "string") throw Error("申請を選んでください");
    return db.transaction(async tx => {
      const table = tx.table<Expense>("expense");
      const row = await table.get(input.id);
      if (!row || row.state !== "submitted") throw Error("承認できる申請ではありません");
      if (row.applicant === user.id) throw Error("自分の申請は承認できません");
      const saved = await table.update(row.id, { state: "approved", approver: user.id }, row.revision);
      return { id: saved.id, state: saved.state, revision: saved.revision }; // 見せてよい項目だけ返す
    });
  },
};
```
