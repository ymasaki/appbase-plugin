# AppSpec reference: commands: effects, records they create, refusals

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app changes `state` or non-editable fields, writes effects, creates records with a command, or needs to know the order and status of refusals.

A command is the only way to change `state` and non-editable fields (a direct create or edit
that sends `state` is refused with 422 状態はコマンドでしか変えられません). It runs in one
transaction: permission check, state check, optional revision check, `requires`,
assignments, history, idempotency.

| key | meaning |
|---|---|
| `id` | camelCase, called as `client.commands.execute("<id>", ...)` |
| `entity` | target entity |
| `creates` | `true`: the command makes a new record of `entity` (below) instead of changing one |
| `allow` | grants (same shape as entity grants) |
| `from` | states the record must be in (empty = any); another state is refused with 422 |
| `to` | resulting state, or choices tried in order: `[{state: approved, when: "record.amount < 100000"}, {state: head_review}]` (only the last may omit `when`); without `to` the state stays |
| `input` | fields the caller passes; a `user` input must be someone who can open the app when it is stored, and one with `roles` someone who holds one of them (checked first, see Field) |
| `let` | named values, a map `<name>: <expression>`, or one record looked up, `<name>: {find}`, read as `let.<name>` in the command's expressions (see [Named values](expressions.md#named-values-let)) |
| `requires` | conditions `{expr, message}`, e.g. `{expr: "record.applicant != user", message: 自分の申請は承認できません}` forbids self-approval |
| `set` | assignments, a map `<field>: <expression>` (see [Expressions](expressions.md#expressions): `user`, `today`, `input.<id>` ...; a YAML number, `true`, `false` or `null` is that fixed value, and a fixed text is written as the expression of it, `"'済'"`), or `<field>: {sequence: <name>}` (the next number of a counter, below; with `per: <expression>`, a separate counter for each value, e.g. each fiscal year). A field is assigned once |
| `effects` | changes to other records (their fields and state) in the same transaction, below |
| `via` | `generate`: the command only receives a `generate` effect's outcome (`result`, see [reference/documents.md](documents.md)); the UI and triggers cannot run it, and it has no `input` |

Operators of a list filter (SDK `where`): `eq` `ne` `gt` `gte` `lt` `lte` (number/date)
`contains` (text), and `in` with a list of 1 to 20 fixed values (`where("state", "in",
["submitted", "approved"])`).

## Effects and sequences

```yaml
# commands/ship.yaml (examples/inventory)
requires:
  - { expr: "input.quantity <= 1000", message: 1回の出庫は1000個までです }
set:
  quantity: "input.quantity"
  ship_no: { sequence: shipment }                 # 1, 2, 3 ... per app and environment
  year_no: { sequence: shipment_year, per: "year(today)" }   # 1, 2, 3 ... again from 1 each year
  ledger_no: { sequence: ledger, start: 1201 }    # 1201, 1202 ... carrying on from paper numbers
effects:
  - update:                                       # change the referenced record
      ref: record.item                            # record.<reference field>, input.<reference input>, a let holding a reference (let.book), or steps through references (record.contract.seal)
      set: { stock: "(target.stock == null ? 0 : target.stock) - input.quantity" }
      requires: [{ expr: "next.stock >= 0", message: 在庫が足りません }]   # next: after the change
  - create:                                       # create a record of another entity
      entity: stock_move
      set: { item: "record.item", shipment: "record.id" }
```

The whole command is one transaction: if any part fails (a condition, a field limit, a
missing or unreadable reference, a permission, a repeated `unique` value), nothing is saved.
The order of the steps, in the command and inside an `update` effect, and the status of each
refusal: see [Refusals: status and order](#refusals-status-and-order).

- Names never change meaning: `record` and `target` are always the stored record **before**
  this command or effect; in an `update` effect's `requires`, `next` is the record **after** its
  change (`next.stock >= 0`, `next.state != target.state`).
- `requires` items are `{expr, message}` (true or false). A command's `requires` are all
  checked and every failing message is returned together; they read the record before the
  command.
- `ref` is `record.<reference field>` or `input.<reference input>`, or steps through references
  from them or from a `let` that holds a reference (`let.book` for a record found with `find`,
  `record.contract.seal`, up to two steps): the entity it lands on is known from the spec. It is
  read like any expression (the runner's rights, the values before the command); an empty value
  refuses the command (`<field name>が空です`).
- `update` sets fields of the record `ref` points to, written like the command's `set`
  (expressions and `sequence`); its expressions read `target`, the record before the change. An
  empty number is `null`, so write `target.n == null ? 0 : target.n` when it should count as 0.
- `update` may also move the record to another state, like a command's own `from`/`to`:

  ```yaml
  effects:
    - update:
        ref: record.request
        from: [advanced, approved]      # the request must be in one of these (optional)
        to: settled                     # its new state; set may be left out
    - update:                           # a course stopped cancels its open applications
        each: { of: application.course, states: [submitted, approved] }
        to: cancelled
        set: { cancel_reason: "'研修中止'" }
  ```

  `to` is one state, or choices `[{state, when}]` (only the last may omit `when`) decided on
  the record before the change: `when` reads what the effect's `set` reads (`target`, `item`,
  `record`, `input`, `let`, ...). `from`/`to` name states of the changed record's entity, which
  must have states. The update grant is checked on the state before (a state the runner may not
  change is refused with 403 before `from`); a record outside `from` is refused with 422
  `<entity name>が「<state>」のため「<command name>」を実行できません` and nothing is saved.
  `target.state` stays the state before and `next.state` is the new one (in `requires`); the
  entity's `rules`, `unique` groups and the history see the new state. An
  `update` needs `set`, `to` or both.
- `create` makes a record of an entity of the app (another one or the command's own); it gets the runner as owner and the initial
  state, and every `required` field must be set. To get the id of a record you make, make it
  with a command that `creates` it (below): its response is the new record.
- Every effect may have `when: <expression>` inside it (`- update: {when: "record.line2 != null", ref: record.line2, ...}`);
  when it is false the effect is skipped, so an empty reference can be left alone.
- A command always saves its own record (revision and history), even when it changes no
  field; its `allow` is what lets the runner do that, not the entity's `update` grants.
- Effects use the runner's own rights: `update` needs `read` and `update` on the record (`rows`
  and `states` included), `create` needs `create`. Mark a `create`/`update` grant with
  `via: command` when it should serve effects only: such a grant does not let anyone create or
  edit those records directly from the UI or SDK.
- Every value a command or an effect assigns is checked against its field (`required`,
  `min`/`max`, `step`, `max_length`, `options`), a fixed value too; `user` fields take only
  people who can open the app (and hold one of the field's `roles`, if it has them), and no effect writes an `owner_field`. Every touched record gets a history row named after the command; an idempotency
  key replays the whole command once. The same record may not be changed twice by one command
  (also when two references hold the same id at run time). Two `update`s of the same reference
  are refused by `appbase check` only when neither has a `when`; with `when`, the run refuses
  them only if both apply (one for the requester's comment, one for the agent's).

A sequence with `per` keeps one counter for each value of its expression (a number, text, date,
datetime, time, user or reference; at most 200 characters as compared): `sequence: quote, per:
"fiscalYear(input.issued_on)"` numbers each fiscal year from 1, and a formula can join the parts
(`'Q-' + string(next.fy) + '-' + pad(next.seq, 4)`). An empty value refuses the command. Like every
sequence, a number is used only when the command succeeds, and a cancelled record's number is not
reused.

## Effects for each record: `each`

```yaml
effects:
  - update:                              # take stock for every line of the order
      each: { of: order_line.order, states: [active] }
      ref: item.product                  # without ref, each line itself is changed
      set: { stock: "target.stock - item.quantity" }
      requires: [{ expr: "next.stock >= 0", message: 在庫が足りません }]
  - create:                              # one stock move per line
      each: { of: order_line.order, states: [active] }
      entity: stock_move
      set: { line: "item.id", quantity: "item.quantity" }
```

- `each` applies an `update` or `create` once per record in its range, reading it as `item`,
  in no set order (a `sequence` it numbers does not follow the order the records were made).
  The range: the records of `of: <entity>.<field>` whose field equals `key` (an expression; default
  `record.id`, so `of: order_line.order` means the lines of this order; an empty key picks nothing),
  optionally in `states`, for which `where` holds ([what it may read](summaries.md#conditions-where-by-place)).
  `update` changes `item` itself, or with `ref: item.<reference field>` the record it points to.
- All the effect rules hold for every record: the runner's rights, field limits, `requires`,
  history, one transaction (if one fails, nothing is saved). The same record may not be changed
  twice, so when two lines may name the same product, prevent it with `unique: [[order, product]]`.
- At most 100 records for all `each` of a command together (kept at 100 to bound transaction
  writes alongside indexes and `on_enter`, see
  [Limits of indexes and reads](summaries.md#limits-of-indexes-and-reads); use `jobs` beyond 100;
  range reading before `where` follows the 1,000-record set limit); more refuses the command with
  422 and saves nothing.
  The records are seen as before the command, and all that `of`, `key` and `states` pick must be readable
  by the runner, before `where` narrows them ([Records a reader cannot read](permissions.md#records-a-reader-cannot-read)).

## Commands that create a record

```yaml
id: addComment
name: コメントする
entity: comment
creates: true
allow: [{ role: requester }, { role: agent }]
input:
  - { id: ticket, name: チケット, type: reference, entity: ticket, required: true }
  - { id: body, name: 本文, type: text, required: true, max_length: 2000 }
requires:
  - { expr: "input.ticket.state != 'closed'", message: 完了したチケットにはコメントできません }
set:
  ticket: "input.ticket"
  body: "input.body"
  no: { sequence: comment }
effects:
  - update: { ref: input.ticket, set: { comments: "(target.comments == null ? 0 : target.comments) + 1" } }
```

- Called without a record: `client.commands.execute("addComment", { input: {...} })` (no
  `recordId` or `expectedRevision`). It returns the new record, with its `id`.
- `record` is the record before the command, so here it has only `record.id`, the id the new
  record will get (use it to point children at it: `order: "record.id"`, or a
  reference of the new record to its own entity at itself, `self: "record.id"`). Other
  `record.<field>`, `record.state`, `requires` on record fields and `ref: record.<field>` are
  refused; read what the caller passes from `input`.
- The new record is saved before the effects, so a child they create can refer to it, but its
  `unique` groups are checked after them: an effect that first moves the source out of a
  group's `where` (a new version replacing a submitted one) lets the new record take the same
  values. If they still repeat, the command is refused and nothing it wrote is kept.
- `set` must give every `required` field (the owner field is set to the runner). No `from`;
  `to` is the state it starts in (default the entity's `initial`, choices allowed).
- `allow` decides who may run it (its `rows` must be `all`, no `states`); the entity's
  `create` grants are not needed, like any command. Effects still use the runner's rights.
- The runner must be able to read the new record, or the command fails and nothing is saved.
  An idempotency key replays the result while the record is still readable.
- Triggers cannot run a command that creates a record.
- A command with `via: generate` works on a record that exists, so it cannot have
  `creates: true`.

## Limits of a command

Limits per command: 10 effects, 10 fields per `update`, 50 expressions (`when`, `let`, `to` choices
of the command and its effects, and an `each`'s `key`/`where` included), 5 `find`s and `each` effects, 100 records for all `each`, 10 sets, 5
sequences (each name once), 20 names read through a reference (a name two steps away,
`record.a.b.c`, counts as two); one expression is at most 1000 characters, 200 elements and 32 levels deep, and a text
result at most 10,000 characters. A sequence fails once it would pass 9,007,199,254,740,991.

## Refusals: status and order

Which status a refusal gets and in which order the checks run, as the core and the other references say them.

Order of a command: permission, `from`, revision, `requires`, `to` (choices are decided on the
record before the change), `set`, effects in order (an effect with a false `when` is skipped),
save, history, idempotency. A `user` input is checked at the start of its command, before
`requires`, when it has a value ([Entity](../README.md#entity)). A command that `creates` its record saves it
before the effects and checks its `unique` groups after them
([Commands that create a record](#commands-that-create-a-record)). Inside an `update` effect: the
runner's `update` grant on the record as it is, its `from`, its `set`, its `to`, then its
`requires`, then the field limits of what it set (so a business message such as 在庫が足りません
comes before 在庫は0以上にしてください), then the entity's `rules` and `unique` with the new state,
save and history.

Order of the checks when a record is written, by any path: the field checks (type, `required`,
`min`/`max`), `snapshot` fields, `formula` fields, `locks`, `rules`, `unique` groups (see each
section). A command's `requires` are all checked and every failing message is returned together;
so are the entity's `rules` that do not hold, and its `locks` that hold (422).

| status | refused |
|---|---|
| 400 | filtering or sorting on a computed field that cannot be filtered on, or comparing a computed aggregate with null ([Computed fields](values.md#computed-fields-values-worked-out-when-read)); a `rows: all` summary filtered on anything but keys written without `by`; a filter one step through a reference that the reader may not use (`<field>では絞り込めません（…）`, [Conditions](summaries.md#conditions-where-by-place)) |
| 403 | a command whose `allow` (with its `states`) does not cover the runner; an `update` effect on a record in a state the runner may not change (before its `from`); filtering or sorting on a field with `read`, a set's key, an `each`'s `of` or a `find` on it, without a grant on all rows in every state (`<field name>では絞り込めません`); an expression reaching a field the runner does not see (`<field name>を読む権限がないため実行できません`); a role with no `read` grant on the entity (its list and records, and its summaries without `rows: all`; a `rows: all` summary counts every record for a reader who holds one of its `roles`, read grant or not); a summary whose `roles` the reader does not hold (`<name>を見る権限がありません`) |
| 404 | a record the person cannot read; a summary id the entity does not declare; a file from a field the person may not see, the same as from an empty one (`<field>にファイルはありません`) |
| 409 | on the cloud, a command run again five times on new counts and still conflicting, with a message to try again ([Sets](expressions.md#sets-counting-and-adding-up-records)) |
| 422 | a state outside the command's own `from` (`「<state>」の状態では「<command name>」を実行できません`); a state outside an `update` effect's `from` (`<entity name>が「<state>」のため「<command name>」を実行できません`); a direct create or edit that sends `state` (状態はコマンドでしか変えられません), a `formula` field or a computed field; a person named in a `user` field or input without one of its `roles`; a `lock`; the entity's `rules`; a summary with more than 1,000 groups, a sum too large to compute, or more than 5,000 records when it reads computed fields |
| 429 | on the cloud, a read of one record that reads more than the record, when the list's query slots are taken (`concurrency_limited`, retryable) |
