# AppBase アプリの作り方: 例（経費申請）

[develop.md](develop.md) の続き。設計の順番どおりに書いた見本と、各段の落とし穴。spec を書く前に読む。

```yaml
# spec/entities/expense.yaml
id: expense
name: 経費申請
owner_field: applicant          # 作成者が自動で入る user 項目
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
    - {role: member, rows: {user: applicant}}
    - {role: manager}
  create:
    - {role: member}
  update:
    - {role: member, rows: {user: applicant}, states: [draft]}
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
  - {expr: "record.applicant != user", message: 自分の申請は承認できません}
set:
  approver: "user"
  decided_on: "today"
```

- 項目の型: `text` `number` `boolean` `date` `datetime` `time` `select` `user` `reference` `file`（`user` 項目は `editable: false` と書く。画面から直接は書けず、コマンドで入れる）。予約 ID: `id` `state` `revision` `created_at` `updated_at`。
  日時は `datetime`（日本時間の分まで `2026-11-10T09:30`。`Z` やオフセットつきも日本時間に直して保存）、時刻は `time`（`09:30`）。時刻を分の数や文字で持たない。日をまたぐ勤務は `datetime` 2つで書く。
- commands の `input` で利用者から値を受け取れる（`user` 型は、そのアプリを開ける人だけ）。式では `input.<id>` で読む。
- 「本人は承認できない」のような規則は画面ではなく `requires` で強制する。
- 項目どうしの規則（終了日は開始日以降、申請中なら金額が必要 など）で、画面・SDK からの直接編集にも効かせたいものはエンティティの `rules`（`{expr, message}`。`next.<項目>`・`next.state` を読む）に書く。コマンドの `requires` はそのコマンドでしか止まらない。空の項目を計算すると満たさない扱いになるので `next.amount == null || ...` のように書く。
  `rules` は `record`（書く前の値。新しいレコードでは `record.id` 以外は null）と、`next`・`record` から参照先を2段まで読める（`next.seal.status != '廃止'`。書く人が読めなくても読むので、`read` の付いた参照先の項目は読めない）。参照先の判定は書いた時点のもので、あとで参照先が変わっても取り消されない。
  規則とコマンドの式は他のレコードの集合を読める。規則では `all.<エンティティ>`（誰が書いても範囲の全件を読む）、コマンドでは `data.<エンティティ>`（実行する人が範囲の全件を読めること）と書く（`all.application.filter(a, a.session == next.id && a.status in ['申込', '承認']).size()`・`.exists(..)`・`.all(..)`・`.map(a, a.hours).sum()`/`min()`/`max()`）。複数のコマンドに同じ上限・存在の確かめを書き写さず、規則に1回書く。集合を読む規則は操作の最後に1回確かめる（同じコマンドで作った明細も数える）。子の集合（`b.親 == next.id`）を読む親の規則は、子の追加・付け替え・取消でも前後の親で確かめる（定員・在庫・月の上限は親に書く。親の規則の `creating()`・`changed()` は親自身の書き込みだけを絞る。`entering()`・`leaving()` は子の書き込みでは偽）。規則が読む参照先は錠なしで読むので、親の状態ですべての書き込みを止めるなら `locks`。同じエンティティの区画（`l.borrower == next.borrower`）を読む規則は「件数・min 0 以上の合計・最大値 <= 固定値」の形だけで、`when`・`except` は書けない（ほかの形は区画の親の規則にする）。締めの月のように親のない集合は、そのレコードを書くときだけ確かめる。子の集合・区画の規則を足す公開は、今のデータが満たしていないと止まる（先にデータを直す）。行の変数は行自身の項目だけを読み、参照先はたどれない。
- 「申請に移るときだけ確かめる」「締結後は金額を変えない」のように、確かめる書き込みを絞る規則は `when` で書く。`when` は `creating()`・`changed('項目', ...)`・`entering('状態', ...)`・`leaving('状態', ...)` と、レコード自身の `record`・`next`（参照はたどれない）・`user`・`today` を読む: `{expr: "next.seal.retired != true", when: "entering('submitted')", message: ...}`、`{expr: "record.amount == next.amount", when: "record.state == 'signed'", except: [correct], message: ...}`。同じ条件をコマンドの `requires` に書き写さない（`changed('state')` で取り下げまで止めない）。
- 「状態に入ったら必ず起きること」（完了したら設備を稼働に戻す、承認されたら台帳を進める）は、各コマンドの `effects` に書き写さず、エンティティの `on_enter: {done: [ {update: ...} ]}` に1回書く。どのコマンド・効果・作成でその状態に入っても、同じトランザクションで、入れた人の権限で動く。`record` は入ったあとのレコード。書けるのは `update` と `notify`。`on_enter` のある状態へ移す効果は書けない（その状態に入れるコマンドに書く）。コマンドの効果と同じレコードを書くと「2回変更」で止まるので、片方にまとめる。
- 履歴（`history(id)`）は、すべての変更について操作・人・時刻・状態を残すが、項目の値は `track` に書いた項目（20まで）の前後だけを残す。監査で「いつ・誰が・何から何に変えたか」を問われる、業務の判断に使う項目（金額・数量・期日・担当者・取引先）は、エンティティを作るときから `track` に書く。記録用のエンティティは作らない。例: 経費申請は `track: [amount, spent_on, approver]`、リース契約は `track: [monthly_fee, months, manager, vendor]`、発注は `track: [quantity, unit_price, due_on, supplier]`。件名・メモ・説明文のような項目は通常は入れない。各行に `changes: [{field, name, from, to}]` が付く（`track` に足す前や外していた間のバージョンはその項目を記録していないので、そのバージョンとの間の変更は出ない）。`read` のある項目は見られる人だけに出る。理由などの値でないものは項目か記録用のエンティティに残す。状態を持ち `track` のないエンティティは検査で「注意」が出る（公開は止まらない）。
- 0.5日単位などの刻みは数の項目の `step: 0.5` で書く（`rules` で `floor` を使って確かめない）。既存の台帳の番号の続きから採番するときは `sequence` に `start: 1201`。
- 部署の所属者全員などへの通知は、`notify` の `users` に `"data.member.filter(m, m.department == record.department && m.state == 'active').map(m, m.person)"`（集合の末尾の `.map(x, x.利用者の項目)`。通知の宛先だけで書ける。200人まで）。
- 定期実行（`spec/app.yaml` の `triggers`）のコマンドの `requires` に止められた行は「飛ばした」と数え、失敗にならない。時期の条件は `triggers` の `where` とあわせてコマンドの `requires` にも書く。`app.yaml` の `triggers` は人ではなくアプリ自身として動くため実行者への通知は届かない（管理画面で作成した旧トリガーで選んだメンバー本人には通知が届く）。
  `creating()`（作るとき）・`!creating()`（変えるとき）・`changed('項目', ...)`（作るときと、挙げた項目が変わる書き込みだけ。状態の変更でも確かめたいときは `'state'` も挙げる。後から廃止された印章が件名の編集を止めないようにする。入力の範囲を確かめる規則（日付は90日以内など）にも付けておくと、関係のない操作（古い記録の返却など）を止めない）。`except: [コマンド, ...]`（取消のコマンドだけ金額を下げられる など）とも併せて書ける。
- 計算・他レコードの更新・別エンティティへの作成・採番は、commands の `set` の式 / `effects`（`update` / `create`）/ `sequence` で書く（例: AppBase の `examples/inventory` の出庫）。条件は `requires` に `{expr, message}` でも書ける。子レコードに親を入れるときは `record.id`。効果のためだけの許可は `via: command` を付け、画面からの直接編集に使わせない。式の `record`・`target` はいつも変更前、効果の `requires` の `next` が変更後。参照先の値は `record.item.unit_price` のように読め、`record`・`input`・`target`・参照を値に持つ `let` からは `input.employee.department.chief` のように2段までたどれる（`item` と `next` は1段。2段の名前は参照を通して読む上限20で2と数える）。担当者は `user` 型の入力と式で割り当てる。重複禁止はエンティティの `unique`。条件で行き先を変えるときは `to` の候補、効果を飛ばすときは `when`。項目の型 `reference`（`entity:` 必須）で他のレコードを指す。画面で計算して保存させない（サーバーで保証されない）。書き方と上限はマスタの文書の「Expressions」「Effects and sequences」「Limits of a command」に従う。
- 作成者以外の人（担当者・借り手・承認者）で読める行や操作できる行を絞るときは `rows: {user: <user項目>}`。
- 人に知らせる（承認待ち・差し戻し・割り当て）は、コマンドの効果 `notify`（`users: [record.applicant]`、`roles: [manager]`、`title`・`body` は文字列の式、`email: true` が既定）。
  文面に書けるのは通知するレコード（`each` なら `item`）の、`read` のない項目・`input`・定数だけ（参照先や `let` は検査で止まる。要る値はレコードに写しておく）。
  受け取るのは、そのレコードを読める人だけで、実行した本人には届かない。画面では `client.notifications.list()`。
  期日の通知（満了30日前・3日前のリマインド・翌朝の催促）は、`spec/app.yaml` の `triggers` で毎日コマンドを動かし、`where: "item.end_on <= addDays(today, 30) && item.notified_on == null"` のように対象を絞って、コマンドで通知した日を記録する（詳細は `reference/automatic.md`）。
  これは回り道ではなく、決まった書き方（自動の失効・満了・催促も同じ）。spec には `triggers` の宣言と、トリガーが動かすコマンド（時期が来ていないレコードを止める `from`・`requires` 付き）を書く。
- 領収書・契約書 PDF・スキャンなどは項目の型 `file`（`accept: [pdf]`・`max_size` MB）。画面は `client.files.upload(...)` で送って返った `id` を項目に入れ、ダウンロードは `client.files.url(...)`。
  「3万円以上は添付必須」は `rules` の `next.receipt != null`。URL の文字列項目で代用しない。
- 見積書・請求書・証明書などの PDF をサーバーで作るときは `spec/templates/<id>.yaml`（`type: pdf`・`entity`・`design`・`data`）と、
  同じフォルダのデザイン `<id>.typ`（Typst で自由に書く。`#import "/appbase.typ": data, yen, number, date` で値と書式を読み、
  画像は `assets: [logo.png]` に並べて `templates/assets/` に置き `/assets/logo.png` で読む。フォントは `BIZ UDPGothic`・`BIZ UDPMincho`）。
  `data` に入れる値は式（`record.customer.name` のように項目を明示）と、明細の並び（`each: {of: line.quote, order: [{field: line_no}]}` と `values`）。
  `read` のある項目は帳票に入れられない。発行コマンドの効果 `generate: {template: quote_sheet, then: attachQuoteSheet}` と、
  結果を受ける `via: generate` のコマンド（`set: {sheet: result.file}`、`to: [{state: issued, when: result.ok}, {state: draft}]`）で書く。
  会社で使っている既存の様式（Word などから書き出した PDF）は `assets: [form.pdf]` に置き、
  `#set page(margin: 0mm, background: image("/assets/form.pdf"))` で背景に敷いて `#place(dx: .., dy: ..)[#data.name]` で値を重ねる（様式の文字の書き換え・入力欄への流し込みはできない）。
  画面で印刷して PDF を添付させない（内容をサーバーが保証できない）。`appbase check` が見本の値で試しに描き、デザインの誤りを行番号つきで返す。
- 給与システム向け・監査向け・月次集計などの CSV は、`spec/templates/<id>.yaml` に `type: csv`・`entity`・`each`（明細の並びと同じ書き方。1行に1件、1000件まで）・
  `columns: [{header: 社員番号, value: item.employee.emp_no}, ...]`（1〜50列、`item`・`record`・`let` を読む式）・`encoding: utf-8`（BOM つき。既定）か `shift_jis` を書く。
  デザインのファイルは要らない。発行は PDF と同じ `generate` と `via: generate` のコマンドで、`accept: [csv]` の `file` 項目に `result.file` を入れる
  （出力したことがレコードに残る。締めた月だけに絞るのはコマンドの `from`・`requires`）。式として動きうる値（`=`・`+`・`-`・`@` などで始まる文字）には `'` が付く。
  画面で一覧をその場で出すだけなら `toCsv(await client.collection("x").where(...).findAll(), columns)` と `downloadCsv(name, text)`（1万件まで、UTF-8）。
- 項目の値を一部の人にだけ見せるときは、項目に `read`（許可と同じ形 `{role, rows: all/{user: <項目>}/{user: <参照>.<項目>}/{member}, states}`。`{parent}` は不可）を書く（例: 登録番号は本人と人事だけ `read: [{role: staff, rows: {user: person}}, {role: hr}]`、取得価額は情シスだけ `read: [{role: it}]`、理由は本人と所属長と人事 `read: [{role: staff, rows: {user: person}}, {role: manager, rows: {user: department.chief}}, {role: hr}]`）。
  所属長や上長を申請に写して、交代のたびに付け替える回り道はしない（項目の `read` の他を読む条件は、全項目で合わせて3回まで）。
  見られない人には、一覧・取得・コマンドの応答からその項目が消え（`null` ではなくキーがない）、その項目での絞り込み・並べ替えと、集合のキー・`find`・`each` の `of` は 403、
  式がその値に触れたコマンドは 403「<項目名>を読む権限がないため実行できません」で止まる。エンティティを分けて写す回り道はしない。
  画面では、項目がない（`undefined`）ときに表示しないように書く。書き込みの許可があれば、見られない人も値を書ける。
  計算項目（集計の `of`・`value`、式）とグループ集計（`group`・値）には `read` のある項目を使えない（集計は、読む役割の全員が全行で見られる項目だけ）。`find` のキー・2段の参照でも、見られない人は 403。
- 「部署の部門長が自分の行」のように、参照先のレコードの人で絞るときは `rows: {user: department.chief}`（参照の項目.参照先の `user` 項目）。read・項目の `read`・update・`allow` のどれでも2段までたどれる（`{user: timesheet.employee.manager}`、勤怠→勤務表→社員の上長。部署や上長を子に写さない）。
  部門長が替われば読める人・承認できる人もすぐ替わるので、申請に承認者を写して追随させる回り道はしない。
  所属（1人が複数の部署、部署に何人も）で絞るときは所属表を作り、`rows: {member: {field: department, of: dept_member.department, user: user, states: [active]}}`（read・項目の `read`・update・`allow` で使える）。所属表を外れればすぐ読めなくなる。
  どちらも参照先・所属表を読む許可は要らない。参照が空・参照先の人が空の行は誰にも開かない。
  読み取りの許可は、他を読む条件をいくつ併用してもよい（所属 `{member}` と `{user: department.chief}` など）。上限は1つの一覧で他を読む回数が3回まで（全役割の条件の合計。同じ条件は `states` が違っても1回。1段の `{user}` と `{member}` は1回、2段は2回、`{parent}` は1回と親の読み取りの許可の分。超えると検査が「走査 5/4」で止める）。`{parent}` の親が他を読む条件を使っていてもよい（親に戻る循環は不可。明細→点検→設備→所属のような孫の `{parent}` も、予算の中なら拠点を写さずに書ける）。
  `read` にも `states` を書ける（`{role: member, states: [published]}` で公開中だけ見せる。一覧・1件・`{parent}`・集計・通知の受け取りのすべてで同じ）。
  `update` とコマンドの `allow` も同じ条件（2段の `{user}`・`{member}`、併用。`{parent}` は不可）を、合わせて3回まで使える。照合はコマンドの前の値（参照先・所属表）で行う。
  誰が見られるかを決める参照（`{user: 参照.項目}` の参照、`{member}` の `field`）を直接編集で書き換えさせると、別の担当へ移せるので、`editable: false` にしてコマンドで変える。
- 担当者に指名できる人を役割で絞るときは、`user` 型の項目（またはコマンドの `user` 入力）に `roles: [agent]` を書く（値を代入するたびに確かめ、役割のない人は「担当者には担当者の役割の人を指定してください」で止まる）。作成者の項目（`owner_field`）には書けない。
- 実行する人の役割で条件や値を変えるときは式の `hasRole('lead')`（例: `hasRole('lead') || record.assignee == user`）。役割ごとにコマンドを分けて複製しない。関数（`functions`）の本体では使えない。
  同じ計算を1つのコマンドの中で何度も書くときは `let`（`let.<名前>` で読む）。新しいレコードを作って ID を画面に返すときは
  `creates: true` のコマンド（`recordId` なしで呼び、作ったレコードが返る。`record` は `record.id` だけ読める）。
  効果の `requires` は項目の `min`/`max` より先に評価されるので、業務の文言はそちらに書く。
- 実行する人の社員台帳など、キーで1件だけ決まるレコードを引くときは `let` の `find`（`let: {me: {find: {of: staff, by: {person: "user"}, states: [active]}}}`）。
  値はそのレコードへの参照（なければ `null`）で、`let.me.department.chief` のようにたどれる。`by` の項目ちょうどの `unique` が要る（`where` は状態だけ。そのときは `find` の `states` はその中）。
  台帳を利用者の項目で写す回り道（入力で社員を選ばせて本人か確かめる など）はしない。「登録されていません」は `requires` の `let.me != null` で出す。
  範囲の行を実行する人が読めないと「読めない<エンティティ名>があるため判定できません」で止まる（`null` にはならない）ので、本人の行は `rows: {user: person}` などで読めるようにする。
- 子レコードの件数・合計で判定するときは集合の式（`data.loan.filter(l, l.borrower == input.who && l.state == 'lending').size()`。合計・最小・最大は `.map(l, l.amount).sum()`・`.min()`・`.max()`）。
  `filter` の最上位の `行の項目 == 値` と状態が読む範囲で、範囲の全件を実行する人が読めないと止まる（1000件まで）。等値を `filter` に書くと範囲が狭まり、`map` の中（`.map(l, l.kind == input.kind ? 1 : 0).sum()`）に書くと狭まらない。空の値は、項目が空の行に一致する（数えないなら `input.who == null ? 0 : data.…`）。
  実行する人が読めない行も数えるときだけ `all.<エンティティ>`（等値は1つだけで真偽の項目は不可、`.size()` か `.map(…).sum()`・`.min()`・`.max()` で終える。空のキーは実行時に止まるので `K == null ? 0 : all.…` と場合分けする。権限一覧に確認が出る）。
  明細ごとに在庫を減らすなど、条件に合う行それぞれに効果を適用するときは効果の `each`。
  複数のコマンドで同じ計算をするときは `app.yaml` の `functions` に書いて `fn.<名前>(...)` で呼ぶ。
  曜日・年月・月末・n か月後は日付関数 `dayOfWeek`（0=日曜〜6=土曜）・`year`/`month`/`day`・`endOfMonth`・`addMonths`（日が無い月は月末にそろえる）で計算し、
  決まった日付と比べるときは `date('2026-04-01')`（文字列の固定値だけ）を使う。日数で月を近似したり、日付の文字列を切り出したりしない。
  `find` で引いたレコードや参照の先のレコードを効果で変えるときは `update: {ref: let.book, ...}`・`ref: record.contract.seal` と書く（画面から参照を渡させない）。
  ある種類の記録だけで重複を禁止する（相手方ごとに NDA は1件）は `unique: [{fields: [counterparty], where: "item.kind == 'NDA'"}]`。null を入れる番兵の項目を作らない。一意の組は8項目まで。
  2つ以上の項目で1件を引く（社員と月で勤務表）は `find: {of: timesheet, by: {employee: "user", month: "yearMonth(input.on)"}}`（その項目ちょうどの `unique` が要る）。検索用に項目をつないだ文字列の項目を作らない。
  年度・年ごとに1から振り直す番号は `set: {seq: {sequence: quote, per: "fiscalYear(input.on)"}}`（区切りの値ごとに別の連番）。
  年月の文字列は `yearMonth(d)`（`'2026-04'`）、満月数は `monthsBetween(a, b)`、期間の重なり（深夜の分など）は `overlapMinutes(始1, 終1, 始2, 終2)`、0詰めの番号は `pad(n, 4)`、日付・日時の早い方と遅い方は `min`・`max`。自作の関数で組み立てない。
  文字列は項目の後に直接メソッドを書ける: `record.code.startsWith('C-')`・`input.name.trim()`・`endsWith`・`indexOf`・`replace`・`lowerAscii`・`upperAscii`・`substring`・`contains`。
  いくつかの値のどれかは `record.kind in ['a', 'b']`（固定値だけ）。
  今の日時は `now`、分の加減と差は `addMinutes`・`minutesBetween`、日時の日付・時刻は `date(dt)`・`time(dt)`。
  年度は `app.yaml` に `fiscal_year: {start_month: 4}` を書いて `fiscalYear(date)`（年度の始まる年）。年度を項目に写して持たない。
  営業日は `app.yaml` の `calendar`（`holidays: japan` で日本の祝日、`closed` に年末年始などの休み、`weekends` は既定で土日）と
  `isBusinessDay(d)`・`addBusinessDays(d, n)`・`businessDays(from, to)`（両端を含む）。土日だけを飛ばす関数を自作しない。営業日の関数はコマンドと `rules` で使い、`formula`・`computed` では使えない。
  コマンドの中の判定（未完了が残っていないか、在庫が足りるか）には、親に件数や合計を持たせて効果で増減させる回り道をせず集合を使う。
- 一覧や詳細に子の件数・合計・最小・最大を出すときは、親の項目に計算項目を書く（`{id: subtotal, name: 小計, type: number, computed: {sum: {of: quote_line.quote, value: item.amount, states: [active]}}}`）。
  読むたびに数えるので保存も「集計し直す」コマンドも要らない。親に合計を持たせて効果で増減させたり、画面で子の一覧を読んで数えたりする回り道はしない。
  同じレコードの式は `computed: {expr: "record.subtotal + fn.tax(record.subtotal)"}`（読めるのは保存した項目・上に書いた計算項目・`today`・`fn.*`。参照はたどれない）。
  `value` は `item.<項目>` だけ（式・`key` は書けない）。条件は `states` と `where`（`where: "item.tax_rate == 10"`。`item.<項目>` と固定の値の比較を `&&` で3つまで）で絞る。数える子は1エンティティ（参照の項目1つ）まで、計算項目は10個まで。
  読む人が読めない子が1件でもあれば値は `null`（担当者が空の子も読めない子に数える）。読めない子も数えて見せるときだけ `rows: all`（権限一覧に確認が出る）。
  計算できない（`null` の計算・0除算・範囲超過）ときもその項目だけ `null` になるので、画面は `null` を「—」などで出す。
  計算項目は書き込めず、並べ替え・`unique`・`rows` には使えない（自分の項目だけから計算する値なら `formula` にすれば絞り込める）。
  計算項目（`expr` も集計も）はコマンドと `rules` の式から読める（`record.remaining`・`next.used`・参照の1段先 `input.contract.expired`・`let.prev.remaining`）。
  集計の計算項目は同じ範囲の集合として数えるので、「使用日数」を computed・規則・`let` の3か所に書き写さない（規則では子の追加・取消のたびに親で確かめる）。
  集計の計算項目の値を `set` で保存できるのは、保存先を見る人が数える子をすべて見られるときだけ（同じレコードで子を `{parent}` か全件で読めるとき、または別のレコードで全員が子を全件読めるとき）。それ以外は検査が止めるので、判定に使う。
  一覧の絞り込みも、集計の計算項目を値と比べる形（`where("used", "lt", 5)`）と、それを比べる真偽の計算項目（`under5 eq true`）で書ける（数える子を全件読める人だけ）。保存する項目・計算項目・`formula` は同じ ID のまま切り替えられない（新しい ID で足す）。
- 自分の項目から計算できる値（総額＝単価×数量、満了日＝開始日＋月数、表示用の番号）を絞り込み・並べ替え・一意・集計に使うときは、
  項目に `formula` を書く（`{id: total, name: 総額, type: number, formula: "next.monthly_fee * next.months"}`）。
  どの経路で書いても保存のたびに計算して保存されるので、値を変える各コマンドに同じ計算を書き写す回り道をしない。
  読めるのは `next.<項目>`（上に書いた `formula` も）・`fn.*`・日付と年度の関数だけで、`today`・`now`・`user`・参照先・集計・営業日は読めない
  （今日で変わる値は計算項目 `computed` に書く）。書き込めず、`required` などは書けない（`rules` で確かめる）。
  採番は、`creates: true` のコマンドの `set` で `sequence` を項目に入れ、`formula` でその項目から番号を組み立てる（`'C-' + string(next.year) + '-' + fn.pad4(next.seq)`）と、番号で一意・絞り込みができる。
  公開はデータを書き換えないので、記録のあるエンティティに `formula` を足す・式を変えることはできない（公開で拒否される）。最初から書いておく。
- 「作ったときの値で止める」値（当時の基準値・作成時の年度・営業日の日数・作った人）は `snapshot` に書く（`{id: lower, name: 当時の下限, type: number, snapshot: "next.check_item.lower"}`）。作るときと、式が読む自分の項目（参照の付け替え・日付の変更）が変わったときだけ計算して保存し、参照先や今日が後で変わっても変わらない。参照先（2段まで）・`today`・`user`・営業日を読めるが、自分の `formula`・`snapshot`・計算項目と集合は読めない。参照先は書く人の権限で読み、その値の写しは参照先を読めない人にも見える（権限一覧に出る。`read` のある参照先の項目は写せない）。コマンドの `set` や効果でも書け（改版の複製で元の値を写す）、そのときは計算しない。最新に追随させたい値は `computed` にし、提出などで止めたいときはそのコマンドの `set` で保存する。値を写すためにコマンドへ同じ計算を書き写さない。
- 「提出したら明細は変えられない」「締めた月の経費は変えられない」のように、親（参照先）の状態でレコードの書き込みを全部止めるときは、
  エンティティに `locks: [{parent: report, states: [submitted, approved], message: 提出後の明細は変えられません}]` を書く。
  直接編集・コマンド・効果・作るコマンドのすべてで、書く前と後の両方で確かめるので、各コマンドの `requires` に親の状態を書き写す回り道をしない。
  月の締めは、月のレコード（月の項目を `unique`、状態に受付中・締め済）を作り、経費から必須の参照で指して（作るコマンドで `find` で引く）、`locks` で締め済を止める。
  参照が空なら止まらないので、止めたい参照は `required` にする。
  `locks` は親を承認・確定するコマンド自身の効果（`each` で明細を確定にする）や、締めた月の承認・支払も止めるので、
  止めた状態でも書くコマンドは `except: [approveReport, payReport]` に挙げる（そのコマンドのレコードと効果だけ通す。直接の編集と他のコマンドは止まったまま）。
  明細を「申請→月次」の締めで止めるように親の親で止めるときは `parent: report.period` と2段で書く（月を明細に写して2つ目の `locks` を書く回り道をしない）。
  規則に `except` を付けて錠の代わりにする回り道はしない（規則は参照先を錠なしで読む）。
- 部署別・月別・科目別などの件数・合計の表は、集計されるエンティティのファイルに `summaries` を書き、画面は `client.collection("expense").summary("by_department_month").where(...).get()` で読む
  （`{id, name, group: [department, {field: spent_on, by: month}], states: [approved], values: {count: {count: true}, total: {sum: item.amount}}, roles: [accounting]}`）。
  画面で一覧を全部読んで数える回り道はしない（一覧は500件までで、読める行しか数えられない）。
  割合は値どうしの式 `rate: {expr: "taken / granted"}`（0で割ると空）、全社合計は `group: []`、直近30日は値の `where: "item.on >= addDays(today, -30)"` で書け、画面で割り算・合計しない。
  `group` は項目（保存した項目・`formula`・計算項目）か `state` を0〜3個（日付・日時は `{field, by: month}` で `'2026-04'`、`by: fiscal_year` で年度。年ごとは年を `formula` の項目にしてキーにする）、`values` は1〜10個で `item.<項目>`（計算項目も。明細の合計 `item.total`、今日で変わる残額 `item.remaining`）。
  値ごとに条件で数えるときは `where`（`new_count: {count: true, where: "item.kind == 'new'"}`。`item.<項目>` と固定の値の比較を `&&` で3つまで。計算項目も比べられる）。
  参照先の項目は1段先まで、キーと `where` に書ける（`group: [report.title, {field: report.work_date, by: month}]`、別々の参照で `group: [department.name, {field: course.held_on, by: fiscal_year}]`、`where: "item.report.state == 'closed'"`）。部署・種別・親の状態・日付を子に写す回り道や、合計を保存し直す回り道をしない。
  読む人が読めない参照先は、参照が空のときと同じく空として数える（キーは空の組、`where` は空との比較）ので、`rows: all` でなくても使える。別々の参照を通るキー・全員は全件読めない参照先は、1つの集計で参照先2つまで（`department` と `course` で2つ）。
  計算項目を読む集計は範囲の行を読んで数えるので5,000件まで（超えたら 422。絞り込む）。値は読む人の一覧に出る値（数える明細に読めないものがあれば空）。`rows: all` の集計では、読む人で値が変わらない計算項目（式と `rows: all` の集計の計算項目）だけ読める。
  結果の各行はグループの項目 ID と `values` の名前を持つので、項目 ID と同じ名前を付けない。並びはグループの昇順で空が先頭。グループが1,000を超えると 422 なので `where` で絞る。
  見られるのは `roles` の人だけ（ほかは 403）。既定はその人が読める行だけを数え、読み取りの許可がない役割は 403。見られない行も数えるときだけ `rows: all`
  （そのとき絞り込みは `by` のないグループの項目だけ。グループに1件しかなければその行の値が分かるので、権限一覧に確認が出る）。
- 状態を変えるのは、そのコマンド自身のレコードなら `to`、別のレコード（参照先・`each` の各行）なら効果の `update` の `from`/`to`
  （例: 精算で申請を精算済みにする `update: {ref: record.request, from: [advanced, approved], to: settled}`、研修の中止で申込をまとめて取り消す
  `update: {each: {of: application.course, states: [submitted, approved]}, to: cancelled}`）。`set` で `state` は書かない（画面・SDK の直接の作成・編集で `state` を送ると「状態はコマンドでしか変えられません」で止まる）。`to` があれば `set` は省ける。
  `to` の候補は変更前の相手（`target`）で決まり、効果の `requires` では `target.state` が変更前、`next.state` が変更後。
  相手の `update` の許可（`states` を含む）は変更前の状態で確かめられ、`from` にない状態なら「<エンティティ名>が「<状態>」のため「<コマンド名>」を実行できません」で止まる。
  親の状態を子の操作で動かすときも、子のコマンドの効果の `to` で直接変える（印の項目や子を作る効果で代わりに表さない）。役割ごとに実行できる状態を分けるときは
  `allow` の各許可に `states` を書く（`allow: [{role: manager, states: [submitted]}, {role: director, states: [escalated]}]`）。
- レコードは削除できない。取り消しは状態で表す。`unique` の組を配列（`[code]`）で書くと全状態の行を数えるので、取り消した行も重複に数えられる。取り消した分を作り直せるようにするには `{ fields: [employee, work_date], where: "item.state in ['draft', 'submitted', 'approved']", message: その日の勤怠はすでにあります }` のように数える状態を `where` で絞る（状態を出た行は値を空け、戻るときに他が取っていれば拒否される）。`message` は重複時の文言。改版のように元のレコードを効果で数える状態の外へ出してから同じ値の新しいバージョンを作るときは、`creates: true` のコマンドの効果の `update` で元の状態を変えればよい（作るコマンドの新しいレコードの `unique` は効果のあとで確かめる。それでも重なれば何も保存されない）。
- 参照先を読めない人が式でたどると、`requires` の文言ではなく「<項目>の参照先が見つかりません」で止まる。業務の文言を出したいときは、
  その人が参照先を読めるように読み取りの許可を書く。
