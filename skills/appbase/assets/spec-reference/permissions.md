# AppSpec reference: permissions: who sees and changes what

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app declares who may read, create, edit or delete records, hides a field from some roles, or limits what a reader may read.

Grant: `role`, `rows`, `states` (in `read` and `update` grants and in a command's `allow`: the
record must be in one of these; a read grant with states covers those records only, for lists,
reading one, a `{parent}` that follows it, summaries and who a notification reaches, e.g.
`read: [{role: member, states: [published]}, {role: hr}]` hides drafts from members; so `allow: [{role: manager, states: [submitted]}, {role: director, states: [submitted, escalated]}]`
lets each role run the command from different states, and anyone else is refused with 403),
`via: command` (create/update only: the grant serves command effects, not direct edits).
A member's effective rights are the union of grants for their roles: someone with two roles
reads what either role reads, so a narrow `{parent}` or `{user}` grant of one role does not
narrow what another role of theirs already reads.

`rows` says which records a grant covers:

| `rows` | records | where |
|---|---|---|
| `all` (default) | every record | everywhere |
| `{user: <user field>}` | that field is the person, e.g. `{user: borrower}` or `{user: approver}`; with the `owner_field`, the records the person created | read, update, command `allow` |
| `{user: <reference field>.<user field>}` | the record the reference points to names the person in that `user` field (its `owner_field` too), e.g. leave requests of the departments they head: `{user: department.chief}` | read, update, command `allow` |
| `{user: <reference>.<reference>.<user field>}` | two steps: the record the reference points to points to a record that names the person, e.g. the days of the timesheets of the employees they manage: `{user: timesheet.employee.manager}` | read, a field's `read`, update, command `allow` |
| `{parent: <reference field>}` | the person can read the record the field points to, with their own read grants on that entity, e.g. comments of tickets they can read: `{parent: ticket}` | read only |
| `{member: {field, of, user, states}}` | a membership table has a row whose `user` field is the person and whose `of` field holds this record's `field`, e.g. contracts of the departments they belong to: `{member: {field: department, of: dept_member.department, user: user, states: [active]}}` (`states`, optional, are the table's) | read, a field's `read`, update, command `allow` |

To let someone see records by two fields (borrower or approver), write two grants. `parent`
follows the referenced entity's own read grants, whatever they are (another `{parent}`, a
`{user: <reference>...}`, a `{member}`, states), within [the read budget](#the-read-budget); a parent that
leads back to the entity is refused, and a record whose reference is empty is not covered. It follows the parent: when a ticket is reassigned, its
comments move with it.

`{user: department.chief}` goes one step and follows the department: when the chief changes, the
new chief reads and approves the department's requests at once (nothing copied onto the request
falls behind). It does not need read on the department; the person learns only whether they are
named there. `{member}` reads the person's own rows of the table (also without read on it), so
a person in several departments reads the records of each, and leaving the table (or its
`states`) closes them at once. `field` and the `of` field hold the same kind of value: references
to the same entity, text or a choice. Both forms decide on stored fields only, and a record is
covered only when the condition holds: an empty reference, a referenced record that is not
there, an empty `user` field or an empty `field` covers nothing. In `update` and `allow`,
`{user: department.chief}` reads the referenced record by primary key on each check (once per
record of an `each`).

A field that decides who sees a record (the reference of `{user: <reference>.<field>}`, the
`field` of `{member}`) moves the record to other people when it changes, so whoever may edit it
may hand the record to someone else: give it `editable: false` and change it with a command.
Records a person cannot read, and a role with no `read` grant on an entity: see
[Records a reader cannot read](#records-a-reader-cannot-read).

A command runs only on a record the runner can read, so `allow: [{role: ...}]` already reaches
only the records that role reads; `allow` may narrow further with `{user}`.

## Field `read`: who sees a value

`read` on a field limits who sees its value among the people who read the record. It lists
grants of the same shape as the entity's (`role`, `rows`: `all`, `{user: <field>}`,
`{user: <reference>.<field>}` (one or two steps) or `{member}`, `states`; not `{parent}`);
without `read`, everyone who reads the record sees the field:

```yaml
- { id: reg_no, name: 登録番号, type: text, read: [{ role: staff, rows: { user: person } }, { role: hr }] }   # the person and HR
- { id: price, name: 取得価額, type: number, read: [{ role: it }] }                             # IT only
- { id: reason, name: 理由, type: text, read: [{ role: staff, rows: { user: person } }, { role: manager, rows: { user: department.chief } }, { role: hr }] }
```

For anyone no grant covers on that record, the field does not exist: lists, records, the
responses of creates, edits and commands (also a replayed idempotency key) leave the key out
(it is not `null`, which means empty). Filtering or sorting a list on the field, and a set's
key, an `each`'s `of` or a `find` on it, need a grant of one of the person's roles on all rows in every state;
otherwise they are refused with 403 `<field name>では絞り込めません` (finding records by a
value tells the value). An expression that reaches the field (`record.price`, a referenced
record's field, a set's `x.price`, in `requires`, `set`, effects or `let`)
stops the command with 403 `<field name>を読む権限がないため実行できません`, naming no value; a
branch that is not evaluated reads nothing (`record.title != '' || record.price > 0`). `all.<entity>`
and a computed aggregate's `rows: all` lift row limits only, never a field's `read`. Writing is not reading: whoever may
write the field (a create or update grant, a command's `set`) can, and does not see it in the
response. The entity's `rules` and `unique` groups are checked on every write whoever writes, also
with hidden fields, so whether a write passes may tell something about them: the rights list
(`appbase check --rights`) points this out. The `owner_field`, and a field that a `{user}` rule of
another field's `read` names, cannot be hidden; a command's `input` has no `read`. History holds
the values of the entity's `track` fields only, and shows each to whoever sees that field on the
record now: someone granted a field later sees its earlier values too
([Records are kept](../README.md#records-are-kept-history-and-track)). The console's data view
(tenant administrators locally, the app owner in the cloud) shows every field.

The reads of computed fields, group summaries, `find` and references followed two steps keep
to the same rule. A computed field is worked out the same for whoever reads it, so it cannot
read a hidden field: an aggregate's `of` reference or `value`, and an `expr`'s `record.<field>`,
may not be fields with `read` (refused when the spec is checked). A summary may group by or add
up a field with `read` only when every role of the summary sees it on every record
(`read: [{role, rows: all}]`); its filters are a list's (403 on a hidden field). `find` matches
like a list's filter (403 `<field name>では絞り込めません`), and a reference followed two steps
stops at a hidden field on either step (403 as above). A field's rule through other records
(`{user: department.chief}`, `{member}`) is decided as the record's rows are: a list or a
read works it out in the same statement as the values (a value it cannot decide is left out),
and an expression of a command decides it when it reaches the field, from the records as they
were before the command. The rules of all the fields' `read` together count toward
[the read budget](#the-read-budget); the field the rule decides by (the reference, a membership's `field`) cannot itself be hidden.

## The read budget

How much one read may read of other records, by place.

| place | what counts | at most |
|---|---|---|
| a list (the entity's `read` grants) | the entity and, for its read grants, other records: a `{user: <reference>.<field>}` or `{member}` reads once, a two-step `{user}` twice, a `{parent}` once plus what the parent's read grants read; the read grants of every role are added up, and the same rule written twice counts once, whatever states its grants name (it is read once for all of them; `{user: department.chief}` and `{user: department.deputy}` are two) | other records three times (a scan of 4, about three times a plain list at worst, measured on DSQL); `appbase check` refuses more (「走査 5/4」) |
| a list's filters | filters through a reference or on a computed aggregate count with the read grants' reads: each subquery a computed field's filter reads, and a field one step through a reference (read in the same statement) | three, with the read grants' other reads |
| a field's `read` | the rules of all the fields' `read` together (the same rule on several fields once), counted as for a list | other records three times |
| `update` grants and the `allow` of an entity's commands | the same rules (two-step `{user}` and `{member}` too, not `{parent}`), counted together, but only the `{member}` rules count there (`{user: <reference>.<field>}` is checked by reading the referenced records by key, one record at a time, which scans nothing) | three |
| a group summary | keys through different reference fields, and a referenced entity some role of the summary does not read in full, read at most two referenced records per summary (`department` and `course`); the read conditions they add (for an entity some role does not read in full) count with the entity's own | the reads' limit (走査 4) |

Each `update` or `allow` rule is checked on the record, from the records (and the membership
table's rows) as they were before the command, so what the command itself changes does not grant
or take away a later effect's right. Other roles may use `all` and `{user: <field>}` freely.

## Records a reader cannot read

Records a person cannot read count differently by place. This is where each place says what
happens; the other sections point here.

| place | a record the reader (or the person running or writing) cannot read |
|---|---|
| lists, reading one record | Records a person cannot read do not exist for them: lists leave them out and reading one fails as not found (404). A role with no `read` grant at all on an entity is refused its list and records (403). |
| a computed field's aggregate ([Computed fields](values.md#computed-fields-values-worked-out-when-read)) | Unless the aggregate says `rows: all`, it counts only when the reader can read every record in range (their read grants on that entity hold, TRUE: a record whose `{user: assignee}` is empty is not readable); if one is not, the value is null (not a part of the total). With `rows: all` it counts every record in range: the value may tell something about records the reader cannot see (a count of one is that record), so the rights list asks to confirm it. |
| a computed aggregate read by a command or a rule | A command counts it as the display does and is refused (「読めない<child>があるため判定できません」) when a record it counts is hidden from the runner (unless `rows: all`). |
| a group summary's records ([Group summaries](summaries.md#group-summaries-counts-and-totals-by-group)) | Without `rows: all` it counts the records the reader's read grants open (TRUE, as for computed fields: an empty `{user: assignee}` is not theirs), the same as listing them all and counting, so it tells nothing new; a role without a read grant on the entity is refused (403). With `rows: all` it counts every record in `states`, also those the reader cannot read (a declared exception). |
| a group summary's referenced records (keys and `where` through a reference) | A referenced record the reader may not read reads as empty, as when the reference is empty or the record is not there: its key is the empty group, a `where` on it compares as empty (`== null` and `!= 'x'` hold, `== 'x'` and orderings do not) and its values are not added up. So a summary tells nothing of records the reader cannot read. With `rows: all` every referenced record is read. A key through a reference shows the referenced records' field to whoever reads the summary, also of records they cannot read (declared by `rows: all`; the rights list says so); without `rows: all` it shows only the readable ones (the others group as empty). |
| a group summary reading computed fields | Without `rows: all` a computed field's value is the one the reader's list shows (an aggregate is null for them when it counts a record they cannot read, and null values are not added up), so it tells nothing new. |
| a set `data.<entity>` in a command or a template ([Sets](expressions.md#sets-counting-and-adding-up-records)) | If the runner cannot read one of the records in range, the operation fails (`読めない<entity name>があるため判定できません`): a decision is never made on part of the records, and nothing of one the runner cannot read is shown. The check applies to every record of the range (the key equalities and the states), before the rest of the condition narrows them. |
| a set `all.<entity>` in a command or a template | Counts every record in range; only its value is used, never a record, but that value may tell something about records the runner cannot read (a count of one is that record), so use it only where the number may be known: the rights list asks to confirm it, and it reaches only so far ([Sets](expressions.md#sets-counting-and-adding-up-records)). |
| `find` ([Looking up one record](expressions.md#looking-up-one-record-find)) | If the runner cannot read the record in range, the command fails like a set `data.<entity>` (`読めない<entity name>があるため判定できません`) instead of reading `null`, so it never says "not registered" for a record that exists. That refusal tells that a record with that key exists (someone else's record in the ledger), as much as a set's does. |
| `each` ([Effects for each record](commands.md#effects-for-each-record-each)) | as for a set `data.<entity>` |
| a set an `on_enter` effect reads ([Entering a state](automatic.md#entering-a-state-on_enter)) | read with the rights of the person who moved the record, like any command: a set with a record they cannot read refuses the operation (`読めない…があるため判定できません`) |
| a set a rule reads, `all.<entity>` ([Rules](rules.md#rules-checks-on-every-write)) | whoever writes (every record counts, also those the writer cannot read; the rule cannot read a field with `read` grants of them) |
| a record a rule reads through a reference | read as it is when this record is written, whoever writes (the writer need not be able to read it), so a rule cannot read a field with `read` grants on a referenced record (whether the write passes would tell its value) |
| a lock's parent ([Locks](rules.md#locks-a-parents-state-stops-every-write)) | read whoever writes (it tells only that the write is locked) |
| a reference field or input ([Entity](../README.md#entity)), and a step through a reference in an expression ([Expressions](expressions.md#expressions)) | fails with `<field>の参照先が見つかりません` (or the `not_found` message of a reference field or input), the same as for a record that is not there |
| a snapshot's referenced record ([Snapshot fields](values.md#snapshot-fields-values-as-of-when-they-were-worked-out)) | read with the writer's read rights: one they cannot read refuses the write |
| who a notification reaches ([Notifications](automatic.md#notifications-notify)) | only people who can read the record it is about after the command |
| a document's values ([reference/documents.md](documents.md)) | read with the runner's rights: a record or a field they cannot read refuses the command |
