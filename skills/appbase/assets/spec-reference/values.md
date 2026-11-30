# AppSpec reference: values worked out: formula, snapshot and computed fields

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when a field is worked out from others: when written (formula), kept as of a moment (snapshot), or when read (computed).

## Formula fields: values worked out when written

```yaml
# entities/lease.yaml
- { id: total, name: 総額, type: number, formula: "next.monthly_fee * next.months" }
- { id: end_on, name: 満了日, type: date, formula: "addDays(addMonths(next.start_on, next.months), -1)" }
# entities/contract.yaml: a number made of a sequence, unique and searchable
- { id: contract_no, name: 契約番号, type: text, formula: "'C-' + string(next.year) + '-' + fn.pad4(next.seq)" }
unique: [[contract_no]]
```

- A field with `formula` is worked out whenever its record is written, by any path (a direct
  create or edit, a command on its own record or one that `creates` it, an effect's `update`,
  `create` and `each`, a trigger), after the values are set and checked and before `locks`,
  `rules` and `unique`, in field order, and stored. An `update` effect's `requires` reads them
  in `next` as they will be saved. Because it is stored, it can be filtered and
  sorted on, used in `unique`, as a summary's key or value, as a computed field's `value`, and
  read by expressions (`record.total`), like any stored field.
- The expression reads the record as it will be saved only: `next.<field>` (stored fields and
  the formulas written above it), `next.id`, `next.state`, `fn.*`, and the functions of
  [Expressions](expressions.md#expressions) (text such as `string` and `pad`, numbers, dates, times,
  `fiscalYear`). It cannot read `today`, `now`, `user`, `hasRole`, a referenced
  record (`next.customer.name`) or sets, nor count business days (also through `fn.*`):
  a stored value must not stop at the moment it was written, depend on who wrote it, or change
  with the platform's calendar. A value that depends on today is a computed field.
- Its type is `text`, `number`, `boolean`, `date`, `datetime` or `time`; it takes no
  `required`, `min`, `max` or `max_length` (check its value with `rules`). A value that cannot be
  worked out (a calculation with `null`, division by zero, a value that does not fit the type) is
  stored empty.
- It cannot be written: a create or edit that sends it is refused (422), and `set` or an
  effect naming it is refused before publishing.
- A formula that reads a field with `read` grants keeps a value worked out from it, so it needs
  `read` grants of its own, each one also a grant of that field (the same or fewer people see
  it); otherwise it is refused before publishing.
- Publishing never rewrites records. So adding a `formula` field to an entity that has records,
  or changing a formula of such an entity (its expression or type, the body of a function it
  calls, or `fiscal_year` when it uses `fiscalYear`) is refused: the existing records' values
  would not be the new definition's. Add or change formulas while the entity has no records.
  Switching a field between stored, `computed` and `formula` under the same id is refused.

## Snapshot fields: values as of when they were worked out

```yaml
# entities/inspection.yaml
- { id: lower, name: 当時の下限, type: number, snapshot: "next.check_item == null ? null : next.check_item.lower" }
- { id: fiscal_year, name: 年度, type: number, snapshot: "fiscalYear(today)" }
- { id: days, name: 日数, type: number, snapshot: "businessDays(next.start_on, next.end_on)" }
- { id: made_by, name: 作った人, type: user, editable: false, snapshot: "user" }
```

- A `snapshot` is worked out when the record is created and when a write changes a field of
  the record its expression reads (a reference it starts from, or `next.state`), and stored;
  otherwise it keeps its value. A later change of the referenced record, of today or of who
  writes does not change it. Use it for what must stay as it was (the bound of when the check
  was made, the fiscal year it was made in); a value that must follow its sources is a
  `computed` field instead (worked out whenever read).
- It reads `next` (the record's entered fields: not `formula`, `snapshot` or computed fields),
  up to two steps through references (`next.check_item.lower`, stored fields there),
  `user`, `today`, `now`, `hasRole`, business days and `fn.*`; not a set. A number,
  text, boolean, date, datetime, time or user field, without `required`, `min`, `max` or
  `max_length` (check it with `rules`). A person cannot write it; a command's `set` or an
  effect may (a copy of a revision keeps the value it had), and that write keeps the
  value set instead of working it out. A `formula` may read it (snapshots are worked out
  first: field checks, snapshots, formulas, locks, rules, unique groups).
- Referenced records are read with the writer's read rights: one they cannot read refuses
  the write (`<field>の参照先が見つかりません`). The value stored is **the writer's copy**,
  like a command's `set`: whoever reads the field sees it, also those who cannot read
  the referenced record. The rights list says so (`明細の単価は、書いた人が読んだ商品の値の写し
  で、商品を全件は読めない監査にも見えます`). A field with `read` grants on the referenced record
  is never copied (it would show wider than it is).
- Like a formula, adding a snapshot or changing its expression on an entity with records is
  refused when publishing (existing values would not be the new definition's).

## Computed fields: values worked out when read

```yaml
# entities/quote.yaml
fields:
  - { id: subtotal, name: 小計, type: number, computed: { sum: { of: quote_line.quote, value: item.amount, states: [active] } } }
  - { id: lines, name: 明細数, type: number, computed: { count: { of: quote_line.quote, states: [active] } } }
  - { id: last_delivery, name: 最終納期, type: date, computed: { max: { of: quote_line.quote, value: item.delivery_on, states: [active] } } }
  - { id: total, name: 税込合計, type: number, computed: { expr: "record.subtotal + fn.tax(record.subtotal)" } }
# entities/department.yaml: everyone sees the department's monthly total
  - { id: monthly_total, name: 月額合計, type: number, computed: { sum: { of: lease.department, value: item.monthly_fee, states: [active], rows: all } } }
```

- A field with `computed` is never stored: its value is worked out every time a record is
  listed or read, from the same moment in the same transaction, so it never falls behind (no
  command needs to count again). It is one of `count`, `sum`, `min`, `max` (an aggregate:
  `{of, states, where, value, rows}`) or `expr`. Its `type` is a number, date, text or boolean that matches the value,
  and it takes no `required`, `min`, `max` or `max_length`.
- An aggregate counts the records of `of: <entity>.<reference field>` that point to this record
  (the reference must point to this entity; `key` cannot be written), optionally in
  `states` and for which `where` holds. `value` is `item.<field>`, a stored number (for `sum`) or
  a number or date (for `min`/`max`) of that entity (a `formula` field too), not an expression.
  What `where` may hold: see [Conditions (`where`) by place](summaries.md#conditions-where-by-place). `count` and `sum` are 0 without records, `min`/`max` null;
  records whose value is null are skipped.
- `expr` reads this record only: its stored fields and the computed fields written above it
  (`record.<field>`, `record.id`, `record.state`), `today` and `fn.*`. It cannot follow a
  reference, nor read `user`, `hasRole`, `input` or `let`: the value is the same for whoever
  reads it.
- Records in range the reader cannot read, and `rows: all`: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read).
- A value that cannot be worked out is null for that record and that field only, and the list or
  read still succeeds, with no reason given: a record the reader cannot read, a calculation with
  null, division by zero, a number past ±9,007,199,254,740,991. Sums are added in double
  precision on both the local engine and the cloud; when the absolute values of a sum's records
  add up past 9,007,199,254,740,991 the sum is null, so whole numbers always add up exactly and
  alike. Decimals may differ in the last digit with the order they are added: round them, or
  keep whole units (yen, minutes).
- Lists and reads include computed fields (also the record a direct create or edit returns; a
  command's result does not). Pass `computed: false` to leave them out and skip what they read
  (see [reference/sdk.md](sdk.md)).
- On the cloud, a read of one record that reads more than the record (its computed fields'
  children, or another entity through a `{user: ref.field}` or `{member}` row rule) shares the
  list's four query slots and 15-second limit, so it can be refused with 429
  `concurrency_limited` (retryable). The record a direct create or edit returns is never refused
  this way: the write is saved, and when the computed fields' read is refused by the resource
  control (no free slot, its time limit, or the control itself unavailable) the record comes back
  without its computed fields (read it again later for them).
- Computed fields cannot be written (a create or edit that sends one is refused, 422; `set` and
  effects cannot name one), sorted on, or filtered on (400: that would count for every record; a
  value worked out from the record itself can be a `formula` field instead, which can), except a
  true/false computed `expr` made only of the record's stored fields and `state`, fixed values,
  `today`, `now` and functions of those, compared with `==`, `!=`, `in`, `<` and the like, and
  joined with `&&`, `||`, `!` and `? :`. Such a field filters with `eq true` and
  `eq false` and finds what a list shows: a record where the expression cannot be worked out
  (shown as null) is in neither. Arithmetic, functions of the record's values (`year(...)`,
  `daysBetween(...)`), methods and other computed expressions are not filtered on. A computed
  aggregate compared with a value (`used lt 5`), and a true/false `expr` comparing one
  (`record.used < 5`), filter too when the reader reads every record it counts (or it
  has `rows: all`) and its `where` does not read through a reference (one that does is shown
  only: 400 `<field>は参照先を読む条件（where）で数える集計なので、絞り込めません`): counted as the display counts, so they find what the list shows; a record
  whose value is null (no record for `min`/`max`, too large) is in no direct comparison, and
  comparing one with null is refused (400). Each subquery the filter reads counts toward the
  read budget. `appbase check` names a true/false computed field no reader can filter by, and a
  computed aggregate whose `where` reads through a reference. Nor are computed fields
  used by `unique`, `rows`, `owner_field`, other aggregates' `of`/`value` or a rule's
  `changed`. A computed `expr` (over the record, `today`, `now`, `fn.*`) is read by a
  command's expressions and by `rules` (`record.overdue`, `next.overdue`, `item.overdue`, and
  `l.overdue` on a record of a set): it is worked out for that record at that moment,
  and one that cannot be worked out fails the command or the rule. A computed aggregate (or an
  `expr` reading one) is read there too (`record.used`, `next.used`,
  `input.contract.remaining`, one step through a reference at most), as the set it counts
  (its children by the reference, with its `states` and `where`): with the set's anchors,
  checks at the end of the operation and checks of the parent's rule on a child's write. When
  the aggregate counts the rule's own entity (a reservation's rule reading
  `next.vehicle.odometer`, the greatest odometer of the vehicle's reservations), the rule reads
  the other records of its own partition, and the limits of a rule on siblings apply
  ([reference/set-rules.md](set-rules.md)). A
  command counts it as the display does (a record it counts that the runner cannot read: see
  [Records a reader cannot read](permissions.md#records-a-reader-cannot-read)). One whose `where` reads
  through a reference is shown only. Its value may be written (`set`, an effect)
  only where every reader of the destination already sees what it counts: on the record it
  belongs to when they read its children through it (`{parent}` or all), or anywhere when they
  read all the children and it has no `read`; otherwise the spec is refused. A value passed
  through a `let` is checked as written anywhere (the second form), so write `record.c` in the
  `set` itself to keep it on its own record. A computed field is not read through a `let` that
  holds a reference unless it is a `find` (write `record.<reference>.<field>`), and a
  notification's text does not read a computed aggregate (a recipient may not read what it
  counts). A referenced record's computed `expr` is read one step away (`input.contract.expired`).
  Publishing refuses turning a stored field into a computed one or back under the same
  id; add a new field instead.
- Limits: 10 computed fields per entity; the aggregates of one entity count one entity through
  one reference field (any number of fields, states and values; one read). A list reads the page
  of records, then once the records that point to that page (at most 500 records' worth).
