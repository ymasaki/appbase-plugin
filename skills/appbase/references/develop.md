# AppBase アプリの作り方

マスタは AppSpec の説明（このスキルの `assets/spec-README.md` が中心の文書、`assets/spec-reference/` が別の文書（権限・規則とロック・計算値・式・コマンド・インデックスと集計・自動で動くものなど。書く部分の別の文書を先に読む）。`appbase.mjs new` で作ったアプリでは `AGENTS.md` の末尾に中心の文書が、`reference/` に別の文書が入っている）と、
クラウドの検査（`appbase.mjs check`）。この資料は設計の順番と落とし穴をまとめたもので、食い違ったらマスタと検査の結果に従う。
未知のキーは検証で拒否されるので、ここにないキーを推測で書かない。

## 設計の順番

1. **役割（roles）** を決める: `spec/app.yaml` の `roles`。例: `member`（社員）、`manager`（部長）。
   誰がどの役割かはアプリではなく、管理画面の「共有」で環境ごとに決める。
2. **データ（entities）** を 1 種類 1 ファイルで書く: 項目、必須、上限、選択肢、作成者（`owner_field`）。
3. **状態と業務操作（states / commands）**: 「下書き → 申請中 → 承認済み」のような流れは `states` と commands で宣言する。
   状態と `editable: false` の項目は commands からしか変わらない。
4. **権限（permissions / allow）**: 読む・作る・直すを役割ごとに。`rows: {user: <作成者の項目>}` で自分の分だけ、`states` で直せる状態を絞る。
5. **画面**: SDK でデータを読み書きし、commands を呼ぶボタンを置く。

## 例（経費申請）

設計の順番どおりに書いた見本と、各段の落とし穴は [develop-example.md](develop-example.md) にある。spec を書く前に必ず読む。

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
await client.collection<Expense>("expense").update(id, { title }, row.revision); // バージョンの確認つき
const history = await client.collection("expense").history(id);

await client.commands.execute("approveExpense", { recordId: row.id, expectedRevision: row.revision });
await client.commands.execute("rejectExpense", { recordId: row.id, input: { reason } });

const notice = await client.properties.get("notice_text");  // 管理画面で入れる設定値（誰でも読める。秘密は入れない）
```

- 演算子: `eq` `ne` `gt` `gte` `lt` `lte`（数値・日付）、`contains`（文字）、`in`（固定値のリスト20個まで。状態をまとめて絞る `where("state", "in", ["lent", "extending"])`）。
  日付の項目（`type: date`）は日だけ（`2026-04-01`）で保存される。書き込みに時刻を付けても日だけが残るので、絞り込みも日だけで送る（`where("due_on", "eq", "2026-04-01")`。時刻付きの文字列は一致しない）。
  参照の1段先の項目でも絞れる（`where("employee.state", "eq", "retired")`、退職者の機器）。読む人が参照先を全件読め、その項目に `read` がないときだけ。集計の `where`・`group` でも `item.employee.state`・`report.state` を書ける（状態を子に写す回り道はしない）。延滞・期限切れのように自分の項目と `today`・`now` の比較だけでできた真偽の計算項目（`computed: {expr}`）は `eq true` / `eq false` で絞り込める（一覧に出る値と同じ結果。算術や `year(...)` などの関数を行の値に使う式は絞り込めない）。
- 一覧は1回 500 件まで。続きは `findPage()` の `next` を `after(next)` に渡す。作成日時の順（既定）でも、ページ取得の間に作られた行は抜けることがある。変わる項目で並べると、途中で変更された行が重複・欠落することがある。
- 全件取得（CSV 出力など）には `findAll({ max })` を使う。重複した行は1件にまとめる。上限（既定1万件）を超えた場合や、同じ続きの位置（`next`）が繰り返された場合はエラーになる。画面では条件を絞るか、再試行するよう案内する。
- 全件数が要る一覧（「全 123 件」の表示やページ数）は `findPage({ count: true })` で `total: { value, exact }` も受け取る（ページ位置・件数によらず、読む人の権限と絞り込みだけで数える。指定しない一覧は今までどおり）。
- ページ番号で飛ぶ一覧（「37ページ目」）は `findPage({ offset: (page - 1) * 100 })` と `limit(100)` で読む（正確な `total` も返る）。使えるのはインデックスだけで読める一覧に限る: 絞り込みなしか、インデックスの先頭の項目への `eq`/`in` 1つで、並びがインデックスの最後の項目。それ以外は拒否されるので、前後への移動（`next`）にする。
- 部署・所属で見える範囲を決める（`{member}`・`{user: 部署.長}`）entity には、その項目を先頭にしたインデックス（例 `[department, created_at]`）を宣言する。部署単位の一覧とページ番号が、件数によらず速く読める。
- 新しいアプリは `format: 1`。表ごとに先に決める: 1万件までに収まる表（マスター・設定・所属）は `max_records: <上限>` を宣言し、インデックスなしでどの項目でも絞れる・並べられる・集計で合計できる。大きくなる表は `max_records` を書かず、画面の一覧の形ごとにインデックスを宣言する（並び＝インデックスの最後の項目、絞り込み＝前の項目への `eq`/`in` か最後の項目の範囲、行の権限の項目は先頭に）。合わない一覧は、行が1件でも 422 `index_required` になるので、開発中に必ず気づく。
- `format: 1` で大きい表に使えないもの: 部分一致（全文検索 `search` を使う）、計算項目での絞り込み、合計（`sum`）の集計（件数だけ、期間をインデックスで絞る）。計算項目の子、`{member}`・`{user: 参照.項目}` が読む表、command の集合・`find`・`each`・帳票の行が読む表は、小さい表にする（`appbase check` が拒否する）。
  絞り込みなし、またはインデックスの先頭項目への `eq` 1つだけ（先頭が `created_at`・`updated_at`・日時・時刻の項目のインデックスは値ごとの数を持たないので除く）で、読む人に行の権限がない（または、その項目の `rows: {user: <項目>}` 1つだけで自分の値を絞る）ときは、インデックスの件数から正確な数（`exact: true`）。インデックスの件数を使えないときは1,000件まで数える。インデックスを5,000件読んで打ち切る場合もある。`exact: false` のときは数えられた件数が下限なので「{value}件以上」と表示する。正確な数が要る一覧には、その絞り込みの項目を先頭にしたインデックス（例 `[manager, due_on]`）を宣言する。
- 一覧に出すエンティティには最初から `indexes: [[created_at]]` を書く（並べ替えない一覧は新しい順なので、これで件数が増えても読む行が返す分だけになる）。ある人・ある値の記録を新しい順に出す一覧（自分の日報、ある取引先の案件）には `[author, created_at]` のように絞る項目を前に、並べる項目を最後に足す。
  速くなるのは「最後の項目で並べ（`orderBy` なしは `created_at` の新しい順）、それより前の項目をすべて `eq` か `in` で絞る」一覧だけ。前の項目は、読む人の読み取りの許可が `rows: {user: <その項目>}` の1つだけのときはそれで絞ったことになる。最後の項目への `gt` などの範囲もそのまま使える。ほかの絞り込みは読んだ行で確かめるので結果はインデックスがないときと同じ（行・順・`next`）。条件に合う行が少なく 5,000 件読んでもページが埋まらない一覧、`contains` を含む一覧は今までどおり全件を読む。
  1エンティティ4つまで、1つは1〜2項目。使える型は `boolean`・`date`・`datetime`・`time`・`select`・`user`・`reference`、`max_length` のある `text`、`min` と `max` をともに ±9007199254740991 以内で書いた `number`。これらの型で保存する `formula`・`snapshot` も指定できる。`computed` と `file` は指定できない。インデックスのキーが1,000バイトを超えうる定義は検査で拒否される。
  インデックスのあるエンティティでは、インデックスに使う値が長すぎる書き込みは 422 `index_value_too_long`、クラウドで1回の操作（効果・`on_enter` の連鎖を含む）が2,500行・8MiBを超える書き込みは 422 `transaction_too_large` で全体が取り消される。公開した後にインデックスを作るので、それまでは今までどおり読む（管理画面のデータのタブに進み具合）。インデックスのないエンティティは検査で「注意」が出る。
- 日本語の全文検索はエンティティに `search: {fields: [title, body], analyzer: ja}` を宣言し、`client.collection("note").searchPage({text, fields: ["title", "body"], limit: 20, after})` で読む。宣言できるのは保存する通常の `text` 1〜4項目（正の `max_length` が必要、合計×4が128KiB以下）、アプリで8エンティティまで。返るのは `{records, next, mode}`。全文検索は日本語の単語をすべて含む行をID順に返し、件数・関連度・抜粋や通常一覧の絞り込みは指定しない。公開後に裏で作り、準備中は1,000行/1MiB以内なら全入力の部分一致（`mode: "contains"`）、大表は503 `search_preparing`。しばらく使われなかった検索は休止していて、休止明けの最初の検索は起きるまで（ふつう10〜30秒）503 `search_preparing`（`reason: "waking"`）になる。`searchPage` はこれを最初の送信から30秒まで自分で待って送り直すので、画面は検索中の表示を出して待ち、アプリで再試行の繰り返しを書かない。それでも `AppBaseError` の `code` が `search_preparing` なら、`message`（「検索を準備しています。少し待って再試行してください」）を表示し、利用者がもう一度検索できるようにする（インデックスの構築中もこの表示になる）。検索を宣言したアプリを開くと、裏で検索を起こし始める。全文検索の更新反映は非同期だが、読む権限と現在のバージョンは返す前に原本で確認する。読む人が120,000行/16MiBを超える対象は422 `search_scope_too_large`。詳細はアプリの `reference/search.md`（同梱の `assets/spec-reference/search.md`）。
- 計算項目は一覧・取得（直接の作成・編集の結果も）に入る（コマンドの結果には入らない）。使わない画面では `.computed(false).findMany()`・`.get(id, { computed: false })` で省くと、子を読まない。クラウドでは子や他エンティティを読む1件の取得も一覧と同じ共有の枠を使い、空きがなければ 429 `concurrency_limited`（再試行できる）。直接の作成・編集は保存され、計算項目の読み取りが資源制御で断られたとき（枠の空きなし・期限切れ・制御の不調）は計算項目を含めない記録を返す。
- 集計は `client.collection("expense").summary("<id>").where(...).get()` で行の配列（グループの項目と値）を読む。合計が大きすぎる（絶対値の和が 2^53−1 超）・グループが1,000超は 422 なので、利用者には絞り込みを案内する。
- 失敗は `AppBaseError`（`status`・`code`・`details`）。権限不足・入力の誤り・バージョンの競合（他の人が先に直した）を、利用者にわかる日本語で出す。
  バージョンの競合は「最新を読み直してからもう一度」と案内する。
- SDK は、公開作業中（503 `publishing`）や読み取りの一時的な失敗（429 `concurrency_limited`、503 `control_unavailable`、502・504、通信の失敗）を、最初の送信から 30 秒まで自動で再試行する（書き込みは `publishing` だけ）。アプリ側で再試行の繰り返しを足さない。尽きると同じ `AppBaseError` が出るので、`publishing` なら「公開作業中です。少し待ってやり直してください」と利用者に出す。
- テナント・アプリ・環境の ID を画面から渡す API はない（ホスト名でサーバーが決める）。

### 外部サービス

外部の API（チャットへ送る、天気を読むなど）は、`spec/app.yaml` の `connections`（送り先の `base_url`・メソッド・呼べる役割・認証の方式と秘密の値のキー）で宣言し、
画面から `client.connections.request(id, {method, path, query?, json?|form?|text?})` でエンジンに送らせる。返るのは `{status, body}`（`body` は文字列。JSON は自分で読む）。
接続を許すのは会社のテナントの管理者（外部アクセスの方針。許されていない接続は `appbase.mjs request` で申請する。[api.md](api.md) の「外部アクセスの申請」）。秘密の値は、管理画面の「接続」タブでアプリオーナーが環境ごとに入れる（値は spec にもコードにも書かない）。詳細はアプリの `reference/connections.md`（同梱の `assets/spec-reference/connections.md`）。
ブラウザから外部への直接 `fetch` は CSP で止まる。OAuth が要るサービス（Google カレンダーなど）・ユーザーごとの接続・ファイル送信はまだできないと利用者に伝える（定期の自動送信は `triggers` や `jobs` から `send` 効果付きコマンドを動かす形で書ける）。
外部のサービスから届く Webhook（チャットのボットなど）は `spec/app.yaml` の `webhooks` で受ける。署名の方式（`hmac_sha256` のほか Discord 等の `ed25519`、Stripe の `pick`/`timestamp_pick`、Meta の `verify_get`、Zoom の `challenge.hmac`、固定応答 `answer` に対応）と本文の場所から入力への写し方を書き、`via: webhook` の作るコマンドを、管理画面で選んだメンバーとして動かす。
コマンドから外へ返信するときは効果 `send` で、宣言した接続から確定の後に最大1回送る。詳細は `reference/webhooks.md`。
古い形の `webhooks`（`verify` などを持つもの）・`integrations`・`secrets`・`connectors`、効果 `call`、`via: call` は `appbase check` と読み込みで拒否される（`integrations`・`secrets`・`connectors` は `connections` を案内する）。

### 外からデータを読ませる

アプリのデータをスクリプトや表計算から読みたいときは、spec にも画面にも何も足さない。アプリを公開した後に、外に出す集計と一覧（項目）を環境ごとに申請し（`appbase.mjs expose`）、テナントの管理者が組織ページ「外からの読み取り」で許可すると、メンバーが自分のアクセストークンでアプリのホストの `/api/ext/v1` から読める（読むだけ。読めるのはその人が画面で読める範囲のうち、許可した項目だけ）。外に出したい件数や合計は、エンティティの `summaries` に集計として宣言しておくと、行を出さずに出せる。許可した項目が読む定義を変えて公開すると、その項目は閉じて申請し直しになる。手順は [deploy.md](deploy.md) の「データを外から読めるようにする」。

## 画面

- 入口は `ui/src/main.tsx`、HTML と CSS は `ui/public/`。ビルドは esbuild（`ui/build.mjs`）で `ui/dist/` に出る。
- React 19 と SDK だけで書く。UI ライブラリ・アイコンパッケージ・Web フォントの追加はしない（依存を足せない。外部の読み込みは CSP で止まる）。
- 環境がステージングのときは `me.app.env` で目印を出す（ひな形に入っている）。
- 文言は平易な日本語。読み込み中・空の一覧・エラーの表示を用意する。
- ログイン・ログアウトの画面は作らない（プラットフォームが持つ。ログアウトは `client.logout()`）。

### 画面を分ける（`screens`）

同じデータを使う「申請する人の画面」と「管理する人の画面」は、アプリを分けずに1つのアプリの画面に分ける（別のアプリのデータは読めない）。詳細は アプリの `reference/screens.md`（同梱の `assets/spec-reference/screens.md`）。

- `spec/app.yaml` に `screens: [{id: main, name: 経費の申請}, {id: admin, name: 経費の管理}]` と書く（1〜10個）。最初の画面は `/`、ほかは `/<id>/` で開く。すでに共有しているアプリに足すときは、最初の画面の id を `main` のままにする（今の共有は `main` の共有になる）。
- 画面ごとに `index.html` を持つページにする。最初の画面のビルドは `ui/dist/`（入口 `ui/src/main.tsx`）、ほかは `ui/dist/<id>/`（入口 `ui/src/<id>/main.tsx`。その画面だけが使う資産も同じフォルダ）。どれかの `index.html` がないビルドは公開で拒否される。ひな形の `ui/build.mjs` は `spec/app.yaml` の `screens` を読んで全画面をこの規約で自動ビルドする（クラウドビルドも同じ規約）。
- 誰がどの画面を開けるかは spec に書かない。管理画面の「共有」で画面ごとに決める。画面はデータの権限を与えない。見せてはいけないデータは画面で隠すだけにせず、ロールの権限で守る。
- 画面の間は普通のリンク（`<a href="/admin/">`）で移る。リンクは `(await client.me()).screens`（開ける画面の `{id, name, path}`。古いエンジンでは無い）にある画面だけ出す。
- 共有している画面を消すバージョン、範囲で渡しているロールを消すバージョンの公開は拒否される。先に管理画面で共有を外す。

### ブラウザの安全の約束（プラットフォームが強制する。緩める方法はない）

- 利用者のデータは React の子要素（テキスト）か `textContent` で表示する。`dangerouslySetInnerHTML`・`innerHTML`・
  `insertAdjacentHTML`・`document.write`・`eval` / `new Function`・動的な `<script>` は使わない（Trusted Types で止まる）。
- 外部のスクリプト・iframe・Worker・Service Worker は使えない。
- リンクはアプリ内の相対パスにする。利用者の入力をそのまま URL にしない（`javascript:` など）。

## データの互換（公開時に検査される）

公開（stage / promote）のとき、新しい定義と環境の実データを照らし合わせ、次は拒否される:

- 値のある項目の削除・型の変更
- 同じ ID の項目を保存する項目・計算項目・`formula` のあいだで変えること
- データのあるエンティティに `formula` の項目を足すこと、`formula` の式（呼ぶ関数・年度の始まりを含む）を変えること
- 使われている選択肢・状態の削除
- 値の入っていない行がある項目を必須にすること

項目・データ型・状態・選択肢の **追加** は安全。項目の名前（`name`）は変えてよいが、ID は変えない。
いらなくなった項目は消さずに画面で使わなくする。

## クラウドに出すアプリの追加の制限

- リクエスト本文 64 KiB、1 レコード 64 KiB、画面のファイル 1 つ 3 MiB、成果物全体 16 MiB・1000 ファイル、AppSpec 256 KiB。超えると拒否される。
- 予定の計算と `now`・`today` は日本時間。
- 定期実行（トリガー）は `app.yaml` の `triggers` に書く（書き方は `reference/automatic.md`）。人ではなくアプリ（オーナーと同じ全ロール）として動くので、実行した人（`user`）を読むコマンドは書けない（`appbase check` が理由を示して断る）。管理画面では止める・再開・今すぐ実行だけで、`triggers` のあるアプリでは管理画面で新しく作れない。クラウドでは 1 回 100 件・45 秒まで（ローカルでは 500 件まで。超えると実行せず失敗として記録されるため `where` を絞る）。
- 定期ジョブ（`app.yaml` の `jobs`。書き方は `reference/jobs.md`）は、クラウドではジョブの実行環境が入ったセルで動く。まだ入っていないセルへの公開は `jobs_not_available` で断られる。実行者は管理画面の「ジョブ」で環境ごとに選ぶ（選ばないと動かない）。1 つのコマンドを条件に合うレコードへ流すだけなら、`app.yaml` の `triggers` で書く。

## ドキュメント（`docs/app.md`）

アプリの目的・業務ルール・触ってはいけない制約・運用メモは `docs/app.md`（および必要に応じた補足の `docs/*.md`）に書く。書いた内容は管理画面の「仕様」タブと設定値・接続・ジョブ・共有の各タブに表示され、AI が次回の改修時に読む前提にもなる。

- **作業の進め方**:
  1. **作業前**: `spec/` や `ui/src/` を読む前に `docs/app.md` と関連する `docs/*.md` を読み、業務背景・用語・触ってはいけない制約を確認する。
  2. **作業後**: 会話で決まった仕様・用語・制約や、追加・変更した設定値・外部接続・Webhook・定期ジョブ・画面の運用メモを `docs/app.md` に自動で反映する。`## 概要と業務の流れ` を埋めたら冒頭の `<!-- appbase-doc-template -->` を外す。業務窓口・決裁者や外部サービスのキー再発行手順など AI が判断できない事実だけ、利用者に 1〜2 問で確認して埋める。
- **標準構造と本番公開の最低基準**:
  - `## 概要と業務の流れ` に「目的」「アプリ外の前後作業」「業務窓口・決裁者」を書く（ラベルや例文・`TODO`/`TBD`/`未記入` を除いた実質本文が 20 文字以上必要）。`<!-- appbase-doc-template -->` が残っている場合や本文不足の場合は、本番昇格（`promote`）で止まる。
  - 構造メモは `## 運用と設定` 配下の見出しごとに `` - `<id>`: <説明> `` 形式で書く: `### 設定値`（`key`）、`### 外部接続`（`connection_id`）、`### Webhook`（`webhook_id`）、`### 定期ジョブ`（`job_id`）、`### 画面`（`screen_id`、2 画面以上のとき）。
  - 設定値の不足警告（`DOC_MISSING_PROPERTY`）は、`ui/src/` 内の `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs` から `client.properties.get("<literal>")` / `'...'` のリテラル呼び出しを静的に抽出して照合する（変数やヘルパー関数経由のキーは抽出対象外）。
- **配置・形式の制約**:
  - `docs/` 配下は小文字 `.md` ファイルのみ（隠しファイル・ドット始まりディレクトリ・シンボリックリンク・`node_modules`・NUL バイトは不可）。
  - 最大 20 ファイル、1 ファイル 32 KiB、raw 合計 128 KiB、構造化後の解析結果 256 KiB まで。
  - API キー・AWS キー・GitHub/Slack トークン・生 Bearer トークン・秘密鍵などは検査で `422 SECRET_TOKEN` 等として拒否される（説明内の認証例は `<TOKEN>` や `$APPBASE_TOKEN` のようなプレースホルダを使う）。
  - 描画は React のテキスト描画で行われ、リンクは `https://` だけを有効なリンクとして扱う（生 HTML タグや `javascript:` は無効化される）。

## 仕上げの確認

```sh
node "<skill>/scripts/appbase.mjs" check <アプリのフォルダ>   # クラウドで spec と docs/ を検査 → cd ui && npm run check（型チェックとビルド）
```

- `spec の検査に合格しました` と `ドキュメント（docs/app.md）: 本番公開の基準を満たしています。`（未記入時は基準未達や注意一覧）が出て、型エラーがなく、`ui/dist/index.html` と `ui/dist/app.js` ができれば合格。
- 「権限の誤り」（このままでは働かない宣言）は直す。「権限の確認」（ほかの人の行まで見られる・変えられる、`when` つきの効果に要る権限が実行者にない など）は依頼の意図どおりか確かめる（`when` つきの効果は、その役割で条件が成り立たないなら問題ない）。
- `--rights` を付けると、役割ごとに「見られる・作れる・変えられる」を文で出す。依頼の意図と照らす（エンティティの `rules` はどの書き込みも止めるので、経路ごとではなく「規則」にエンティティごとに1行で出る）。ステージングと本番の違いは管理画面の「権限」タブで見られる。
- 動作はステージングに出して、役割ごとに実際に操作して確かめる（[deploy.md](deploy.md)）。役割の違う人の確認は、管理画面の「共有」でその人を足して頼む。
