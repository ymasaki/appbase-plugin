# AppSpec reference: indexes, group summaries and conditions by place

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app declares `indexes` for its lists, counts or totals records by group, or writes a `where` condition (what each place allows).

## Indexes: lists that read only the rows they return

`indexes`: lists of fields the platform keeps an index of, e.g. `[[created_at], [author, created_at], [author, date]]`. Rows are kept in the written order, then by record id: a list that filters the leading field with `eq`/`in` and sorts by the last one can read only the rows it returns. An entity without `indexes` behaves exactly as before.
Declare `[created_at]` on every entity shown in a list, and `[<field>, created_at]` for a list of one person's or one value's records newest first. `appbase check` recommends an index for each entity without one.
Every number of this section and the next is in [Limits of indexes and reads](#limits-of-indexes-and-reads).

**What may be listed.** `created_at` and `updated_at`, and fields of these types: `boolean`, `date`, `datetime`, `time`, `select`, `user`, `reference`, `text` with `max_length`, `number` with both `min` and `max` within ±9007199254740991; stored `formula`/`snapshot` fields of these types too; never `computed` or `file`.

**Which lists read through an index.** A list does when all of these hold:

- It is sorted by the index's last field. No `order` sorts by `created_at` newest first, so it needs an index ending in `created_at`, e.g. `[created_at]`.
- Every field before the last has an `eq` or `in` filter, or is the field of the reader's only row rule: `rows: {user: <field>}`, `{user: <reference>.<field>}` or `{member: {field: <field>, ...}}`. One rule: two rules for one role, roles OR'd, a rule limited to states and a two-step `{user}` are not used.
- For `{user: <reference>.<field>}` and `{member}`, the values the rule allows the reader (the departments they head or belong to) hold the field: a list of a department's records by `[department, created_at]` reads only their pages; a filter on a department outside them reads nothing.

A range (`gt`, `gte`, `lt`, `lte`, `eq`) on the last field narrows the rows read; other filters are checked on the rows read. Such a list returns exactly what it returns without the index (the same rows, order and `next`).
A list that does not fill its page within the index entries one page may read, a `contains` filter, or a list no index fits reads every record as before.
On the cloud a list read through an index does not wait for a search slot unless its row rules, field `read` grants, filters or computed counts read another entity.

**Totals.** A list asked with `count: true` (SDK `findPage({ count: true })`) also returns `total: {value, exact}`: how many records the reader may read that match its filters, whatever its page (`after`, `limit`); a list not asked returns and costs what it did.

- The total is exact, from counts each index keeps for all its rows and per value of its first field (not when that field is `created_at`, `updated_at`, a `datetime` or a `time`), when the list has no filter or exactly one `eq` on the first field of an index that counts its values, and the reader has no row rule or only the one rule `rows: {user: <that field>}` filtering for themselves.
- Otherwise the matching records are counted up to the counted total's limit (`{value: 1000, exact: false}` means 1,000 or more) through an index the list fits (within the index entries one page may read, then `exact: false` with what was counted), or by reading the records as before.
- While an index is built, built again (once after the platform update that added the counts) or has many changes of its counts not merged yet, its totals are counted the slower way.

**Building.** A newly declared index is built after publishing (the admin data tab shows its progress); until it is ready lists read as before.

## Reads in format 1: small tables and what an index holds

In `format: 1` the platform refuses a read for its shape, so a refusal shows while the app has one record, not on the day it has ten thousand.

- **Small tables.** An entity with `max_records: N` holds at most N records: a create past it is refused (422 `<name>は<N>件までです`), and a release that lowers it below the records there is stopped. Any read may read it whole: lists by any field, summaries with sums, computed fields counting it, `contains` (for an N within its limit), and commands' sets, `find` and `each`.
- **Large tables** (no `max_records`) are read only through an index that holds the whole read: the list is sorted by the index's last field, every filter is an `eq`/`in` on a field before the last or a range on the last, and the reader's row rule is none, or one `{user: <field>}`, `{user: <reference>.<field>}` or `{member}` rule on a field before the last. Anything else is refused whatever the number of records (422 `index_required`); while the index is built, 503 `index_building` (try again). Equal values of a list sorted newest first come by record id, descending.
- `appbase check` refuses, for a large table: a computed field counting it from another entity, a `{user: <reference>...}` or `{member}` rule through it, a command's set, `find` or `each` and a document's rows reading it, a summary of it with a `sum` or reading a computed field, and a summary of any table grouping or filtering through a reference to it. Declare `max_records` on it, or read a stored field instead.
- A filter on a computed field is refused (422 `filter_unavailable`); `contains` on a large table, or on a small one past the limit for `contains`, too (422 `contains_unavailable`): use full-text `search`, which in `format: 1` answers 503 while its index is prepared rather than matching substrings.
- A summary of a large table counts (`count`) records in a range an index reads: its filters bound the index's last field, and a reader's `{user: <field>}` rule is held by a field before the last (`indexes: [[owner, day]]`). A range past its limit is refused (422 `range_too_large`); narrow the range.
- A list by a `{member}` or `{user: <reference>.<field>}` rule reads through the reader's values, up to their limit (more: 422 `too_many_members`, with a filter on the field too). A page by number (`findPage({ offset })`) is accepted within the limit of a page by number.
- A list by a `{member}` rule reads the reader's memberships through the membership table's index that starts with its `user` field (declare `indexes: [[user, created_at]]` there; `appbase check` recommends it), or the whole membership table without one.

## Limits of indexes and reads

| what | at most | past it |
|---|---|---|
| indexes of one entity | 4 | refused when checked |
| fields of one index | 1 or 2 | refused when checked |
| an index's key | 1000 bytes (each `text` character counted as 4 bytes, the longest option of a `select`) | refused when checked; a write whose `user`, `reference` or other values make the key longer: 422 `index_value_too_long` |
| one transaction that writes an entity with indexes, on the cloud (a create, update or command with its effects and `on_enter` chain, history and index rows) | 2,500 rows or 8 MiB | is refused whole with 422 `transaction_too_large` (without indexes the database's own limit of 3,000 rows and 10 MiB applies, as before) |
| the values a `{user: <reference>.<field>}` or `{member}` rule allows one reader | 50 | `format: 0`: the list reads as before; `format: 1`: 422 `too_many_members` |
| the membership or department entity such a rule reads | 5,000 records (`format: 0`) | the list reads as before |
| index entries one page, or one counted total, may read | 5,000 | the list reads every record as before; the total is `exact: false` with what was counted |
| a counted total that is not exact | 1,000 | `{value: 1000, exact: false}` |
| `max_records` of a small table | 1 to 10000 | refused when checked |
| a small table a `contains` filter reads (`format: 1`) | `max_records` of 1000 | 422 `contains_unavailable` |
| records in the range a summary of a large table counts (`format: 1`) | 100,000 | 422 `range_too_large` |
| a page by number (`format: 1`): the runs it may read (the values of its `eq`/`in`, or 50 for the reader's memberships) times `offset + limit` | 100,000 | not accepted |

## Group summaries: counts and totals by group

```yaml
# entities/expense.yaml
summaries:
  - id: by_department_month
    name: 部署別・月別の経費
    group: [department, { field: spent_on, by: month }]   # a field, or a date field by month or fiscal year
    states: [approved, paid]
    values:
      count: { count: true }
      total: { sum: item.amount }
    roles: [accounting, director]
    rows: all                          # left out: counts only the expenses the reader may read
  - id: my_by_category
    name: 自分の科目別
    group: [category]
    values: { total: { sum: item.amount } }
    roles: [member]                    # a member counts the expenses they can read
```

```ts
const rows = await client.collection("expense").summary("by_department_month")
  .where("department", "eq", deptId)       // the list's operators
  .get();
// [{ department: "d1", spent_on: "2026-04", count: 12, total: 384000 }, ...]
```

- `group` is 0 to 3 keys (none: one row for all the records counted; with `rows: all` it then
  takes no filter), each a stored field of the entity (any type, a `formula` field too)
  or `state`, or `{field, by: month}` (the text `'2026-04'`) / `{field, by: fiscal_year}` (the
  number of the year the fiscal year starts in; needs `fiscal_year` in `app.yaml`) of a date or
  datetime field; each field once. A key may also be a
  computed field of the entity (`overdue`, `{field: due_on_calc, by: month}`) or a field (or
  `state`) of the record a reference points to, one step away:
  `<reference field>.<field>` (`device.kind`, `report.state`, `{field: session.held_on, by: month}`),
  keys going through different reference fields too (`[department.name, {field: course.held_on, by: month}]`),
  neither the references nor the field having `read` grants; the
  key's name in each row is written the same (`"device.kind"`), and an empty reference
  groups as empty. `values` is a map of 1 to 10 names, each `{count: true}` or `{sum: item.<field>}`
  (a number): a stored field or a computed field of the
  entity (`item.total`, an `expr` or an aggregate). Each value takes an optional `where`
  (`new_count: {count: true, where: "item.kind == 'new'"}`; what it may hold: see
  [Conditions (`where`) by place](#conditions-where-by-place)). A value may instead be
  `{expr}` over the other values of the same summary by name, worked out on each row after
  they are counted (`rate: {expr: "taken / granted"}`): null when one is empty or it divides
  by 0; it shows nothing the summary does not show already.
  `states` picks the records to count. No other expression can be written.
- Records the reader cannot read, the summary's own and those its keys and values reach through
  a reference: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read). Keys through different reference fields count toward
  [the read budget](permissions.md#the-read-budget).
- A summary reading computed fields reads its records (at most 5,000; more is refused with 422
  `計算項目を数える集計は5000件までです。絞り込んでください`, never counted in part), works the
  fields out as a list does at one point in time (the rows and the counts in one transaction,
  one `today` for all) and counts them on the server; the others are counted in SQL. The value
  of a computed field without `rows: all`: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read). A `rows: all` summary may read only computed fields that are the same for
  everyone: an `expr` (it reads no field with `read` grants) and aggregates with `rows: all`,
  and `expr`s reading only those.
- Each result row holds the keys under their field ids and the values under their names, so a
  value's name may not be a key's field id (refused when the spec is checked).
  `count` and `sum` are numbers (a sum of null values only is 0).
- Only people with one of `roles` read it (others: 403 `<name>を見る権限がありません`; an id the
  entity does not declare: 404). Which records it counts, with and without `rows: all`: see
  [Records a reader cannot read](permissions.md#records-a-reader-cannot-read). With `rows: all` it may be
  filtered only on keys written without `by` (400 otherwise): filtering on another field could single out one record. It is
  not anonymous: a group of one record shows that record's values, so the rights list asks to
  confirm it. It may be filtered on a key through a reference like any key without `by`, by the
  value shown in the rows.
- Filters are the list's (`where` with the same operators). Rows come in ascending order of the
  keys, empty values first (an empty value is one group). A `reference` or `user` key sorts by
  the id it stores, not by a name: to order by a name, also group by the referenced name
  (`department.name`, with `rows: all`) or sort on screen. At most 1,000 groups: more is refused
  (422 `グループが多すぎます（1000件まで）。絞り込んでください`), never cut short; narrow it with
  `where`. Sums are added in double precision on both the local engine and the cloud; when the
  absolute values of a group's records add up past 9,007,199,254,740,991 the summary is refused
  (422 `合計が大きすぎて計算できません`), so whole numbers always add up exactly and alike.
  Decimals may differ in the last digit with the order they are added.
- A summary reads the entity's records once, as a list does (with the reader's read condition
  when it has no `rows: all`), whatever the number of groups, under the same time limit; a field
  through a reference also reads the referenced record by primary key. A summary reading
  computed fields also counts their aggregates 500 records at a time, in the same transaction and
  time limit. At most 10 summaries per entity.

## Conditions (`where`) by place

A `where` (and a list's filters) picks records in several places; what it may hold differs by
place. This is where each place says it; the other sections point here.

| place | what it may hold |
|---|---|
| a `unique` group's `where` ([Entity](../README.md#entity)) | comparisons of the record's stored fields with fixed values, written as a computed field's `where`, and `item.state in ['a', 'b']` or `== 'a'` (states of the entity; not counted toward the three comparisons). A group whose `where` is only the state is the one a `find` may use |
| a computed field's aggregate ([Computed fields](values.md#computed-fields-values-worked-out-when-read)) | up to three comparisons of that entity's stored fields with fixed values joined by `&&`, written like any expression: `where: "item.tax_rate == 10 && item.amount > 0"` (`== != < <= > >=`; `null` with `==`/`!=` only; `item.x != 'a'` holds for an empty `x`; a date, datetime or time is written as it is stored: `'2026-04-01'`, `'2026-04-01T09:30'`, `'09:30'`; `item.state == 'open'` / `!= 'open'` with a state of that entity). A field may also be one step through a reference (`item.report.state == 'closed'`) when the aggregate has `rows: all` or every role that reads this entity reads the referenced entity in full (all rows, every state). It is counted in SQL, so nothing else can be written there. A field with `read` grants cannot be compared there (counting by it would tell its values). |
| a group summary's value ([Group summaries](#group-summaries-counts-and-totals-by-group)) | fixed comparisons as for computed fields; here the value compared may also be `today`, `now` and functions of them, worked out when the summary is read (`where: "item.on >= addDays(today, -30)"`), and the field may be a computed field (`item.remaining > 0`) or one step through a reference (`where: "item.report.state == 'closed'"`) |
| an `each`, of an effect or of a document's rows ([Effects for each record](commands.md#effects-for-each-record-each)) | `where` reads each record as `item` (`item.<field>`, `item.id`, `item.state`, one step through a reference), besides every name the command's expressions read (`record`, `input`, `user`, `today`, `let`, `fn`); not a set |
| `find` ([Looking up one record](expressions.md#looking-up-one-record-find)) | no `where` (`by` only) |
| a set, `data.<entity>.filter(x, ...)` or `all.<entity>.filter(x, ...)` ([Sets](expressions.md#sets-counting-and-adding-up-records)) | `x.<field>` reads a field of each record (its own fields, `id` and `state`; not through a reference); the top-level `&&` terms `x.<field> == <value not reading x>` and `x.state == 'a'` (or `in [...]`) pick the records read (the range); the whole condition is then checked on each. `all.` in a command or a template takes exactly one such equality; on a rule over the other records of its own entity, more is refused ([reference/set-rules.md](set-rules.md)). |
| a list's filters (SDK `where`) | `eq` `ne` `gt` `gte` `lt` `lte` `contains`, and `in` with 1 to 20 fixed values ([Command](commands.md)). A filter may name a field one step through a reference (`.where("employee.state", "eq", "retired")`, `"report.state"`) when the reader sees the reference on every record, reads the entity it points to in full (all rows, every state) and that field has no `read`; otherwise 400 `<field>では絞り込めません（…）`. It is read in the same statement and counts toward [the read budget](permissions.md#the-read-budget). A field with `read` grants: [Field `read`](permissions.md#field-read-who-sees-a-value); a computed field: [Computed fields](values.md#computed-fields-values-worked-out-when-read); a reference: `eq`/`ne`; a file: `eq`/`ne` `null` only. |
| a group summary's filters | the list's (`where` with the same operators); with `rows: all`, only keys written without `by` |
| a trigger's filters ([Running on a schedule](automatic.md#running-on-a-schedule-triggers)) | the same fields and operators as lists; a value may be `{{today}}`, `{{today+N}}` or `{{today-N}}`, and `null` with `eq`/`ne` |
