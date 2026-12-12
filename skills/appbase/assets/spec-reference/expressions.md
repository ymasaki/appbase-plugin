# AppSpec reference: expressions, functions and lookups

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when writing an expression (`requires`, `when`, `set`, a formula), a named value `let`, a `find` of one record, or a count or a sum over records (a set).

## Expressions

Expressions are written like [CEL](https://cel.dev/):

- values: numbers, `'text'`/`"text"`, `true` `false` `null`; `record.<field>` (the command's
  record before this command, including `record.id` and `record.state`), `input.<id>`,
  `target.<field>` (in `update` only, its `set`, `to` choices and `requires`, with `target.id`
  and `target.state`, the state before), `next.<field>` (in an `update` effect's `requires`;
  `next.state` is the state its `to` moves the record to), `let.<name>` (the command's named values), `user`,
  `today` (the date in Japan, UTC+9), `now` (the time in Japan to the minute, a `datetime`),
  `hasRole('<role id>')` (below).
  `record.id` is a reference to the record, so it can be stored in a child's reference field.
- up to two steps through references: `record.item.unit_price`, `input.other.state`,
  `target.department.chief`, `input.employee.department.chief`, `let.me.department.chief`
  (from `record`, `input`, `target`, `next` and a `let` whose value is a reference; `item`
  goes one step). Each step reads one record by its id: the
  record is read with the runner's read rights when
  the expression actually reaches it (not for a branch that is not taken), and like every
  other name it shows the record **before** the command, even after an earlier effect changed
  it (compute from `next` within that effect instead). An empty reference on the way reads as `null`; a record that is missing or
  cannot be read fails like an unreadable reference, naming the field of the step that led
  there (`<field name>の参照先が見つかりません`).
  This holds inside `requires` too: `input.ticket.assignee == user` cannot answer with its own
  message for a ticket the runner cannot read, because reading it already fails (and does not
  tell whether the ticket exists).
- sets of records, `data.<entity>...` and `all.<entity>...` (a count, a sum or a condition over
  an entity's records): see [Sets](#sets-counting-and-adding-up-records).
- operators: `+ - * / %` (`+` also joins two texts), `== != < <= > >=`, `&& || !`,
  `cond ? a : b`, parentheses. `&&`, `||` and `?:` evaluate only what they need. `<` `>` compare
  numbers, dates, and texts (by character code). `x in ['a', 'b']` is true when `x` equals one of
  the fixed values listed (texts, numbers, booleans or `null`, at most 20; it means
  `x == 'a' || x == 'b'`).
- functions: `round(x)` `round(x, digits 0-6)` (halves away from zero), `floor` `ceil` `abs`
  `min(a, b)` `max(a, b)` (two numbers, or two dates, datetimes or times) `string(x)` (a date gives `2026-11-09`, a reference its id)
  `size(text)` `pad(n, width)` (a whole number 0 or more with zeros in
  front: `pad(12, 4)` is `'0012'`; width 1-20); the date and time functions are in
  [reference/dates.md](dates.md).
- Texts have methods, written right after the value: `record.code.startsWith('C-')`,
  `input.name.trim()`, `record.title.lowerAscii().contains('test')`. `substring(start, end)`
  (by character, end optional), `contains(s)`, `startsWith(s)`, `endsWith(s)`, `indexOf(s)`
  (the position of the first match, -1 if none), `replace(from, to)` (every match), `trim()`,
  `lowerAscii()`, `upperAscii()` (only A-Z and a-z change), `size()`. On an empty value (`null`)
  they fail, like the other functions.
  `hasRole('lead')` is true when the person running holds that role in this app environment
  (as read for the run, with their other rights): `hasRole('lead') || record.assignee == user`.
  Its argument is a text literal naming a role of `app.yaml`. It works in every expression of
  a command (`requires`, `set`, `let`, `to` choices, effects, a set's condition and value) and
  in an entity's `rules`, but not in a function's body (functions read only their arguments).
  It reads only the runner's own roles; another person's roles are checked only by `roles` on
  a `user` field or input. Write one command with `hasRole` rather than one copy per role.
- Dates, times and business days (`addDays`, `daysBetween`, `yearMonth`, `addMonths`, fixed dates such as
  `date('2026-04-01')`, `fiscalYear`, `isBusinessDay` and the rest): see
  [reference/dates.md](dates.md).
- Numbers are binary fractions like JavaScript's, so `0.1 + 0.2` is not exactly `0.3`: round
  sums of fractions you store (`round(x, 2)`), or keep amounts in whole units (yen, minutes).
- `null` (an empty value) is allowed only with `==`/`!=`, as a branch of `?:`, or as the result;
  anything else with `null` fails, as do division by zero, invalid dates and any number beyond
  ±9,007,199,254,740,991.
- A result must fit its field: `appbase check` checks types, and at run time the value goes
  through the field's `required`/`min`/`max`/`max_length`/`options` (in an `update` effect,
  after its `requires`; elsewhere when the value is assigned). So when every `requires` of the
  effect holds but a value is over a field's `max`, the field's own message is returned.

## Functions

```yaml
# app.yaml
functions:
  tax:
    params: [{ id: amount, type: number }]
    expr: "floor(amount * 0.1)"
  dueDate:
    params: [{ id: start, type: date }, { id: days, type: number }, { id: urgent, type: boolean }]
    expr: "addDays(start, urgent ? ceil(days / 2) : days)"
# a command
set:
  due_on: "fn.dueDate(today, record.category.days, record.priority == 'high')"
  total: "let.subtotal + fn.tax(let.subtotal)"
```

- Any expression of any command calls `fn.<name>(arguments)`. A function's body is one
  expression that reads only its parameters (not `record`, `input`, `user`, `today`...: pass
  what it needs) and may call the other functions, in whatever order they are written; no
  function calls itself, directly or through others.
- Parameters are `{id, type}` with a type of `number`, `text`, `boolean`, `date`, `datetime`, `time` or
  `user`; arguments must match (or be `null`). Names are camelCase, and a parameter takes no name the
  language reads (`record`, `input`, `user`, `let`, `item`, `all` ...). A function may take no parameters
  (`params: []`): a value used in several places, such as a threshold (`fn.approvalLimit()`), is written once.
  At most 30 functions with 5 parameters each; an expression with the functions it calls expanded may be at most 2000 elements.

## Named values: `let`

```yaml
let:
  over: "let.hours > 45"            # lets read each other, in whatever order they are written
  hours: "daysBetween(record.start_on, record.end_on) * 8"
requires:
  - { expr: "!let.over || input.reason != null", message: 理由を書いてください }
set:
  work_hours: "let.hours"
```

`let` is a map of names, each an expression or a `find` (below). Every expression of the command
(`requires`, `to` choices, `set`, and effects' `when`, `set` and `requires`) reads `let.<name>`. A
`let` reads `record`, `input`, `user`, `today`, references (up to two steps), sets and the other lets
(one that reads itself, directly or through others, is refused), not `target` or `next`, so it has one
value wherever it is used. It is computed the first time an expression reaches it, once per run (an
unused `let` is never computed and reads nothing). A `let` whose value is a reference (a `find`, or an
expression such as `record.department`) can be followed like a reference field: `let.me.department`,
`let.me.department.chief` (two steps). Any other `let` has nothing beyond it (`let.hours.x` is refused).
Lets count toward the 50 expressions.

## Looking up one record: `find`

```yaml
# entities/staff.yaml
unique: [{ fields: [person], where: "item.state == 'active'" }]   # one record per person while active
# commands/create_claim.yaml
let:
  me: { find: { of: staff, by: { person: "user" }, states: [active] } }
requires:
  - { expr: "let.me != null", message: 社員台帳に登録されていません }
set:
  staff: "let.me"
  department: "let.me.department"
  approver: "let.me.department.chief"
```

- `find` takes `of: <entity>`, `by` with one expression per field (up to 8: `by: { employee:
  "user", month: "yearMonth(input.work_date)" }`) and `states` (the states of the records
  looked in), and nothing else. Every field must equal its value. Its value is a reference to
  the record in range, or `null` when there is none, so it can be stored in a reference field
  of that entity and followed (`let.me.department`).
- At most one record is in range by declaration: `appbase check` requires a `unique` group of
  exactly the fields of `by`, with no `where` or a `where` of the state only, and then the
  find's `states` must be among the group's (`find needs a unique group of staff on [person]
  exactly`). Publishing checks the existing data against `unique`, so two records never match.
- An empty value matches nothing, and a `unique` group does not count records whose field is
  empty. So a key field that may be empty (a lot some products do not
  have) cannot be looked up by its emptiness: give it a value that stands for none.
- A record in range the runner cannot read: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read). Grant read on
  the records to whoever runs the command (e.g. `{user: person}` for their own record).
- Like every name, it sees the records **before** the command, is read once when an expression
  first reaches it, and counts toward the 5 `find`s and `each` effects.

## Sets: counting and adding up records

```yaml
let:
  lending: "data.loan.filter(l, l.borrower == input.borrower && l.state == 'lending').size()"   # what the borrower has out now
  subtotal: "data.order_line.filter(l, l.order == record.id && l.state == 'active').map(l, l.amount).sum()"
requires:
  - { expr: "let.lending < 3", message: 同時に借りられるのは3件までです }
```

- A set is `data.<entity>` or `all.<entity>`, then `.filter(x, <condition>)` (it may be left out),
  then `.size()`, `.exists(y, c)`, `.all(y, c)` or `.map(y, <value>).sum()` / `.min()` / `.max()`.
  Inside, `x.<field>` reads a field of each record (its own fields, `id`, `state`, a computed
  `expr`; not through a reference, and no other set). `sum` skips empty values (0 for no record;
  `null` when the sizes of the values add up past 9,007,199,254,740,991); `min` and `max` take
  numbers, dates, datetimes or times (`null` for no record). A record whose condition or value
  cannot be worked out fails the operation.
- **The range**: the top-level `&&` terms `x.<stored field> == <value not reading x>` and
  `x.state == 'a'` (or `in [...]`) pick the records read; the whole condition is then checked on
  each. `==` is as everywhere, so an empty value picks the records whose field is empty: write
  `input.who == null ? 0 : data.loan...` to count nothing for it. More than 1000 records in the
  range refuses the operation with 422 (`…が多すぎて数えられません（1000件まで）`, nothing is saved),
  however few the rest of the condition keeps; the cap bounds memory and transaction time while
  giving headroom for ~300-person workspaces (use `jobs` or narrower keys beyond it). An equality
  in the `filter` narrows the range; the same condition in the `map` does not:

  ```yaml
  n: "data.entry.filter(e, e.project == record.id).map(e, e.kind == input.kind ? 1 : 0).sum()"   # range: the project's entries
  n: "data.entry.filter(e, e.project == record.id && e.kind == input.kind).size()"               # range: those of that kind
  ```
- The two names say whose records are read, and mean the same wherever they are written:

  | | the records of the range | written in |
  |---|---|---|
  | `data.<entity>` | must all be readable by the person running, else the operation is refused (`読めない<entity name>があるため判定できません`): nothing is decided on a part of them | a command, an `on_enter`, a template, a notification's `users` |
  | `all.<entity>` | are all read, whoever runs or writes | an entity's `rules` (the only one there), a command, a template; never a notification's `users` itself (a value read through a `let` or in `when` can still change who is told) |

  Neither is written in a function, a `formula`, a `snapshot`, a computed field, a rule's `when`,
  a notification's text, or where `item` is already a record (an `each`, another set).
- `all.` in a command or a template counts records the person running may not read. Only its value is
  used, but a value may tell of them (a count of one is that record), so the rights list asks to confirm
  it (`見られない<entity name>も数えます`), publishing shows it as wider, and it reaches only so far: its
  `filter` picks the range by one stored field that is not true/false (`x.<field> == <value>`; an equality
  on another field goes in the `map`, orderings and states may follow with `&&`); it ends in `.size()` or
  `.map(...).sum()` / `.min()` / `.max()` of numbers or dates (write an `exists` as a count with a
  condition); an empty key is refused when it runs (`<entity name>を数えるキーが空のため実行できません`:
  write the empty case, `input.item == null ? 0 : all.loan...`); a field's `read` grants still hold; and a
  record that cannot be worked out fails with `<entity name>の条件を計算できません` (or `…の値を計算できません`),
  naming no value. An `on_enter` reads a computed field with `rows: all` on the parent instead.
- In a command a set shows the records **before** the command, like every name (a record an earlier
  effect changed counts as it was; records the command creates are not counted). It is read when an
  expression first reaches it, once per run, the same range once. At most 10 sets in one command, one
  template or one entity's rules.
- Limits decided by a set or a `find` hold when people run commands at the same time:
  two loans counted for the same borrower at once never both commit on the old count. On the
  cloud, writes that change the set (records of that key entering or leaving
  it, or changing a counted value) and the command that counts it conflict, and the later one
  is run again on the new count (up to five tries; past that, `409` with a message to try again).
  Writes of the same key are then one at a time; other keys are not slowed. What is kept is the
  count of the set against the writes into it; a value read through a reference (`record.item.
  price`) is read without a lock, so operations that read each other through references (also
  mixed with sets, or three or more of them in a cycle) may all commit where no one-at-a-time
  order would let them. Use `locks` (it reads the parent `FOR UPDATE`) for a state that must stop
  every write.
