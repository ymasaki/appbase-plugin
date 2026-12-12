# AppSpec reference: rules and locks: checks on every write

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app must refuse a write that breaks a condition on the record, its children or its parent (a total, a limit, a closed month).

## Rules: checks on every write

```yaml
# entities/contract.yaml
rules:
  - { expr: "next.end_on == null || next.end_on >= next.start_on", message: 終了日は開始日以降にしてください }
  - { expr: "next.state == 'draft' || next.amount != null", message: 申請には金額が必要です }
```

- An entity's `rules` hold on every path that writes one of its records: a direct create or
  edit from the UI or SDK, a command on its own record (also one that `creates` it), an
  effect's `update`, `create` and `each`, and a trigger. A command's `requires` stop only that
  command; use `rules` for what must hold between fields however the record is written.
- Each rule is a true/false expression read just before the record is saved, after the field
  checks (type, `required`, `min`/`max`). Every rule that does not hold returns its `message`
  (required), all together, as an input error (422), and nothing of the operation is saved.
- A rule reads `next`, the record as it will be saved (`next.<field>`, `next.id`,
  `next.state`, the state a command or effect moves it to), `record`, the record before the
  write (on a new record only `record.id`; every other field is `null`), `user`, `today`,
  `now`, `hasRole` and `fn.*`. It cannot read `input`, `target`, `let` or `item`,
  whose meaning depends on the path. The usual limits on one expression apply.
- A rule may follow references up to two steps from `next` or `record`
  (`next.seal.status`, `next.contract.seal.status`). The referenced record is read as it is
  when this record is written, whoever writes (see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read)). It is a check at the moment of writing: a later change to the
  referenced record does not undo this write, and is not stopped by this rule (use
  `changed()` below so that it does not stop later edits either). The referenced record is read without a
  lock (as it is in this transaction), so a concurrent change of it may pass alongside this
  write; to stop every write while a parent is in some states, use `locks`, which reads the
  parent `FOR UPDATE`. At most 20 records are read for the
  rules of one write; past that a rule does not hold.
- A rule checks every write unless it says which. `when` is true for the writes the
  rule checks. It reads the record itself before and after the write (`record.<field>`,
  `next.<field>`, no references), `user`, `today`, `now`, `hasRole`, `fn.*`, and four functions
  found only here: `creating()` (a new record), `changed('<field or state>', ...)` (a new
  record, or one of those values changes: a rule about the seal does not stop editing the
  title of a contract whose seal was retired later; to check only later edits, write
  `!creating() && changed('grade')`), `entering('<state>', ...)` (the record moves into one of
  those states, or is created in it), `leaving('<state>', ...)` (it moves out of one). A `when`
  that cannot be worked out (comparing `null`) checks the rule. `except: [<command>, ...]`
  leaves out the writes of those commands (on their own record or by their effects, such as a
  command that cancels and may lower the amount); with `when`, both must let the write through.
  Checking fewer writes is shown as wider when publishing. A rule on siblings
  ([reference/set-rules.md](set-rules.md)) takes neither.

```yaml
rules:
  - { expr: "next.seal.retired != true", when: "entering('submitted')", message: 廃止された印章では申請できません }   # only on submitting
  - { expr: "next.desired_on >= today", when: "creating() || changed('desired_on') || entering('submitted')", message: 希望日は今日以降にしてください }
  - { expr: "record.amount == next.amount", when: "record.state == 'signed'", except: [correctContract], message: 締結後は金額を変えられません }   # a field frozen by state
  - { expr: "record.amount == null || next.amount >= record.amount", when: "!creating()", except: [void], message: 金額は下げられません }
```
- A rule may read sets of records, written `all.<entity>` (it holds whoever writes, so it reads every
  record of the range; see [Sets](expressions.md#sets-counting-and-adding-up-records)): the children of the
  record, the other records of a partition of its entity, or another entity's records. For no two records with the same values, use `unique`; for a limit on the number or the
  total of records, write a rule on the parent entity, on its children (below). A limit with no
  parent (the other records of a partition of the same entity, another entity's records) is in
  [reference/set-rules.md](set-rules.md).

```yaml
# entities/session.yaml: lowering the capacity, adding an application or moving one stop alike
rules:
  - expr: "next.capacity >= all.application.filter(a, a.session == next.id && a.status in ['申込', '承認']).size()"
    message: 定員を超えます
```
- A rule reading a set is checked once per record **when the operation ends**, on the state
  with all of its writes (a command that creates two applications counts both; one that
  breaks a rule for a moment and puts it right passes), whoever writes (records the writer cannot
  read: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read)).
  A rule reading only the record and references is checked when the record is written, as
  before.
  - **Children** (`all.B.filter(b, b.<reference to this entity> == next.id ...)`): a write
    of a B that creates it or changes a field the set reads (the reference, its state, the
    fields in the condition or value) also checks the rule on the record it pointed to and the
    one it points to. The parent is not written then: `entering()` and `leaving()` are false (a
    rule with `when: "entering('submitted')"` is not checked), while `creating()` and
    `changed()` cannot be known, so a `when` that depends on them checks the rule (a rule with
    `when: "changed('capacity')"` is still checked when a child is added or moved). This holds
    for a `when` that looks always false, too: `creating() && !creating()` is unknown there.
    `except` narrows only the parent's own writes.
  - **Siblings** (`all.E` on the rule's own entity E) and **other sets** (another entity's
    records, not its children): when they are checked and what a sibling rule may be, in
    [reference/set-rules.md](set-rules.md).
  - Concurrent writes: a rule's set and each write that moves a record into or out of it take
    the same anchor (the referenced parent, or a row for the key's values), so two of them never
    both commit on an old count; on the cloud the later one is run again on the new count. A
    write of the same partition is committed one at a time. This holds for the set; a reference
    the rule reads is read without a lock (see [Sets](expressions.md#sets-counting-and-adding-up-records), and `locks`).
  - More than 1000 records in a set refuses the operation with 422
    (`<名前>が多すぎて規則を確かめられません（1000件まで）`, nothing is saved; same memory and time
    bound as [Sets](expressions.md#sets-counting-and-adding-up-records)). At most 10 sets in one
    entity's rules.
- A rule that cannot be computed (adding `null`, a missing date) does not hold, so its message
  is returned: say how an empty field counts, as in `next.amount == null || next.amount > 0`.
- At most 20 rules per entity. Publishing does not check existing records against new rules;
  a record meets them the next time it is written. A new (or changed) rule on a partition
  (children or siblings) is the exception: publishing checks it on every record of the
  entity as the data is now (as nobody: no `user`, no role; at most 2000 records; its `when`
  read as for a parent above, and not at all with `entering()` or `leaving()`, a rule about a
  write) and is refused, with the number of records that do not meet it, until the data is put
  right. An entity without `rules` is written as before.

## Locks: a parent's state stops every write

```yaml
# entities/line.yaml: a line cannot change once its report is submitted
locks:
  - { parent: report, states: [submitted, approved, paid], message: 提出後の明細は変えられません }
# entities/expense.yaml: a closed month stops its expenses (the month is a record they refer to)
  - { parent: period, states: [closed], message: 締めた月の経費は変えられません }
# entities/line.yaml: approving the report still settles its lines
  - { parent: report, states: [submitted, approved], except: [approveReport], message: 提出後の明細は変えられません }
# entities/line.yaml: the month of the line's report closed (two references away)
  - { parent: report.period, states: [closed], message: 締めた月の明細は変えられません }
```

- An entity's `locks` (at most 5, one per `parent`: list all its states in one; `report` and
  `report.period` are two parents and may both be written) are checked on every path that writes one of its records (a
  direct create or edit, its commands, a command that `creates` it, an effect's `update`,
  `create` and `each`, a trigger), on the record **before** the write and **after** it: when
  the record its `parent` reference points to (on either side) is in one of `states`, the write
  is refused with `message` (422) and nothing of the operation is saved. When several locks
  hold, the refusal has each of their messages. So a line cannot be
  moved off a submitted report, nor onto one. An empty reference locks nothing: make it
  `required` when it must. Reads are not locked.
- `parent` may go two references away (`report.period`): the record between (the
  report the line points to, before and after the write) is read in the write's transaction
  (`FOR UPDATE` on the cloud) for the reference it holds now, then that record's state. So a
  line cannot be written while its report's month is closed, nor moved onto or off a report of
  a closed month, and moving the report to another month at the same time as writing the line
  conflicts like closing the month does. A missing or empty step locks nothing.
- Checked after the `formula` fields and before `rules`. The check reads the referenced record
  whoever writes (it tells only that the write is locked), in the write's transaction; on the
  cloud it reads it `FOR UPDATE`, so changing the parent's state (submitting, closing a month)
  and writing one of its records at the same time conflict and one is retried: no write slips
  past a lock. Writes of two records of the same parent at the same time conflict the same way.
- A period (a month, a fiscal year) is closed the same way: keep a record per period (an
  entity with a unique month field and states such as open and closed), refer to it from each
  record (`required`, set by a command with `find`), and lock on its closed state. A record
  cannot be written for a period whose record does not exist yet. When the date that picks the
  period can be edited directly, add a rule that keeps them together
  (`next.period == null || next.period.month == yearMonth(next.spent_on)`): otherwise moving
  the date leaves the record on the old period's lock.
- `except` names commands whose writes the lock lets through: their own record and
  their effects (approving a report settles its lines with `each`; closing a month still lets
  its payment go), and the `on_enter` effects of a state they move a record into (they run as
  that command). Direct edits and other commands stay stopped. Without it a lock stops the
  parent's own commands too.
- The rights list shows each lock once per entity, under 規則 (with 「…とその効果を除く」).
  Adding a lock or a state to it narrows what can be written; removing one, or adding a command
  to `except`, widens it (広がる).
