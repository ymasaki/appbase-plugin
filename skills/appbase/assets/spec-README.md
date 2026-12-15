# AppSpec v0

An app is a directory with a declarative spec and a UI:

```
spec/app.yaml             app id, name, roles
spec/entities/<id>.yaml   one entity (data type) per file
spec/commands/<id>.yaml   one business command per file
spec/templates/<id>.yaml  a document the server makes (PDF or CSV), its design and images beside it when used
ui/                       React + TypeScript, talks to the platform only through @appbase/sdk
ui/dist/                  build output that gets installed
```

Validate with `appbase check <app-dir>`. The validator is the source of truth
(`engine/crates/appspec`); unknown keys are rejected. A spec in an earlier form is refused too: the check
says so, and `appbase convert <app-dir>` rewrites it (naming what it cannot rewrite, and writing nothing then).

The check also reads, from the spec alone, what each role may see and change and prints
findings: declarations that can never work (a command allowed to a role that cannot read its
record, an effect needing a right the runner lacks, a `via: command` grant no effect uses, a
non-editable field nothing writes, a state no command reaches) and rows opened to other people
(a role reading or directly editing every row of an entity with an `owner_field`). An effect
with `when` that needs a right the runner lacks is listed to confirm, not as an error: the
role may never meet its condition. Findings do not fail the check. `--rights` lists every
role's rights in words (each path with the states it starts from, an `each` effect with the
states of its range, the records a command looks up with `find` (読むもの), and what stops it;
an entity's `rules` and `locks`, which stop every write, once per entity under 規則); `--against <other-app-dir>`
lists what changes for people compared with another version (rights, fields, states, command
inputs and refusals; changes that give someone more are marked 広がる; a change that may give more without being shown to give less, such as another condition on the state an effect moves a record to, is marked 広がる too). The management
console's 権限 tab shows the same for each environment, with staging's changes from production
and who each trigger runs as (the member chosen there, or the app itself for `triggers`).

This document is the core: the app, its entities and their fields, which every app uses. The
rest is kept in separate references in `reference/` beside it, each small enough to read in one
go: permissions, checks on every write, values worked out, expressions, commands, what runs by
itself (notifications, triggers), documents and files, dates and business days, rules on sets
without a parent, connections to outside APIs, and the SDK. Read the ones the app needs before
writing that part of the spec (see [The references](#the-references)).

## app.yaml

| key | meaning |
|---|---|
| `id` | lowercase identifier, at most 63 characters, not `www`. Names the app's hosts: `<id>.<domain>` (production), `staging.<id>.<domain>`; `_` becomes `-` in host names |
| `name` | display name |
| `icon` | a `.png` or `.svg` file of the built UI, at most 64 KiB (`icon.svg` from `ui/public/`): the app's picture in the service screen's app list and the favicon of every screen. Public: served at `/_icon` on the app's hosts, before signing in too, whatever screens one may open. A page's own `<link rel="icon">` still wins on that page. Publishing refuses a missing or unreadable file; optional |
| `format` | `1` (new apps) or `0`. In `1`, a read of a large table is accepted or refused for its shape, never for how many records there are: see [Reads in format 1](reference/summaries.md#reads-in-format-1-small-tables-and-what-an-index-holds). `0` keeps every meaning it had |
| `roles` | list of `{id, name}`; users get roles per app environment |
| `functions` | named expressions every command can call, `fn.<name>(...)` (see [Functions](reference/expressions.md#functions)), optional |
| `fiscal_year` | `{start_month: 4}`: the month a fiscal year starts (1-12), for `fiscalYear(date)` and `by: fiscal_year`; optional. A fiscal year is named by the year it starts in (with 4, 2026-04-01 to 2027-03-31 is 2026) |
| `calendar` | days off for the business-day functions (see [reference/dates.md](reference/dates.md)), optional |
| `connections` | outside APIs the UI may call through the engine (see [reference/connections.md](reference/connections.md)), optional |
| `screens` | several screens in one app, `{id, name}` each: the first at `/`, the others at `/<id>/`; who opens each is set in the management console (see [reference/screens.md](reference/screens.md)), optional |
| `triggers` | Optional schedules that run commands on matching records. See [Scheduled triggers](reference/automatic.md#running-on-a-schedule-triggers). |
| `jobs` | TypeScript under `server/jobs/` the platform runs on a schedule, `{id, name, code, every}` each; its calls to the app go through as a member chosen in the management console, and in the cloud it reaches nothing else (see [reference/jobs.md](reference/jobs.md)), optional |
| `webhooks` | signed posts from outside services (a chat bot), each running a `via: webhook` command as a member chosen in the management console (see [reference/webhooks.md](reference/webhooks.md)), optional |

Outside APIs are reached only through declared `connections`: the UI or a command's `send` asks, and the engine sends
to the declared destination while the tenant's outside-access policy (set by a tenant
administrator) allows it, or an approved request of the app owner does. Nothing else of a
spec reaches outside.

## Entity

An optional `search: {fields: [title, body], analyzer: ja}` declares Japanese full-text
search on stored text fields. See [Full-text search](reference/search.md) for its limits,
asynchronous indexing, current permissions and `searchPage` API.

| key | meaning |
|---|---|
| `id`, `name` | identifier and display name |
| `fields` | list of fields (below) |
| `owner_field` | a `user` field; set to the creator. Grants name it like any `user` field, `rows: {user: <owner field>}`. It never changes (no command or effect writes it), so for a person who can be replaced later (an assignee, a person in charge) use another `user` field |
| `unique` | groups of 1 to 8 fields whose values may not repeat across records: see [Unique groups](#unique-groups-values-that-may-not-repeat) |
| `states` | `{initial, values: [{id, name}]}`. Stored as the record's `state`; only a command changes it: its own record with its `to`, another record with an `update` effect's `from`/`to` (see [Commands](reference/commands.md)) |
| `permissions` | `read`, `create`, `update`: lists of grants |
| `rules` | up to 20 `{expr, message}`: conditions every record must meet whenever it is written, by any path (see [Rules](reference/rules.md#rules-checks-on-every-write)) |
| `locks` | up to 5 `{parent, states, message}`: while the record a reference field points to (or the one its own reference points to, `report.period`) is in one of `states`, no path may create or change these records (see [Locks](reference/rules.md#locks-a-parents-state-stops-every-write)) |
| `indexes` | up to 4 lists of 1 or 2 fields the platform keeps an index of: see [Indexes](reference/summaries.md#indexes-lists-that-read-only-the-rows-they-return) |
| `max_records` | 1 to 10000: a small table. A create past it is refused (422). In `format: 1` any read may read it whole; a table without it is read only through its indexes |
| `summaries` | up to 10 group summaries of these records (counts and sums by up to three keys), read by name from the SDK (see [Group summaries](reference/summaries.md#group-summaries-counts-and-totals-by-group)) |

Field: `id`, `name`, `type` (`text` `number` `boolean` `date` `datetime` `time` `select` `user` `reference` `file`),
`required` (a text of spaces only counts as empty), `editable` (default true; false means only commands write it, also when a record is
created from the UI or SDK, so a direct create of an entity with a required non-editable field is refused, 422 `<field>は必須です`, unless the field is filled by itself, as `owner_field` is: create its records with a command),
`min`/`max` (number), `step` (number: the value must be a whole multiple of it, `0.5` for half
days, `1` for whole numbers), `max_length` (text), `options` (select), `entity` (reference),
`roles` (user, below), `read` (who may see the value; see [Field `read`](reference/permissions.md#field-read-who-sees-a-value)), `accept`/`max_size` (file, below),
`computed` (a value worked out when the record is read; see
[Computed fields](reference/values.md#computed-fields-values-worked-out-when-read)), `formula` (a value worked out
from the record itself whenever it is written, and stored; see
[Formula fields](reference/values.md#formula-fields-values-worked-out-when-written)),
`snapshot` (a value kept as of the time it was calculated. See [Snapshot fields](reference/values.md#snapshot-fields-values-as-of-when-they-were-worked-out)).

A `datetime` is a time in Japan (UTC+9) to the minute, stored as `2026-11-10T09:30`; a write
may also send seconds or an RFC 3339 time with an offset (`2026-11-10T00:30:00Z`), which is
stored converted to Japan time with the seconds dropped. A `time` is a time of day, stored as
`09:30` (`09:30:15` is stored as `09:30`; `9:30` and `24:00` are refused). Both sort and compare
correctly as stored, and list filters (`gt`, `lte`, ...) take them in any of the accepted forms.
A `date` is a day, stored as `2026-11-10`; a write may send more after it (`2026-11-10T09:30:00Z`),
which is dropped as written (the day is not converted). Filter a date by its day alone.
A shift past midnight is a pair of `datetime`s, not of `time`s.

A `user` value is a person's user id (as `client.users()` lists them, and as `user` reads in
expressions). A `user` field says `editable: false` (one that does not is refused): it is not
written directly from the UI or SDK; commands set it (an expression such as `user` or
`input.assignee`), and the person must be able to open this app environment.

`roles: [agent]` on a `user` field (or a command's `user` input) limits who may be named to
people who hold one of those roles (from `app.yaml`) in this app environment; anyone else, also
someone who cannot open the app or does not exist, is refused with
`担当者には担当者の役割の人を指定してください` (422; the field's name and the roles' names). A field
is checked whenever a value is assigned to it: by a command's `set` or an effect's `set`, also
when it assigns the value the field already had (an assignee who lost the role cannot be set
again), and by a direct create or edit that sends it. A write that does not assign the field
does not check it, so a person who lost the role does not block unrelated changes. An input is
checked at the start of its command, before `requires`, when it has a value. The check reads
the same one row as "can open the app", so it reads no more. The `owner_field` cannot have
`roles` (it is always the creator: limit who may create with `create` grants or `allow`).
Whether a `roles` check passes tells whether the person named holds one of the roles; that is
what the declaration discloses, and nothing more.

```yaml
- { id: assignee, name: 担当者, type: user, editable: false, roles: [agent] }
```

A `reference` holds the id of a record of `entity` (an entity of the same app). Every new
or changed reference, from the UI or from a command, must name a record of that entity in
the same environment that the person can read; otherwise the change fails with
「<field>の参照先が見つかりません」, or the field's own `not_found` message (on a field
or a command's input: `not_found: 受付中の研修ではありません`), the same whether the record is
not there or cannot be read. A command's input is checked with its own `not_found` (write it on
the input too; it is not taken from the field the input fills), also when the command stores it
in a field as it is (`<field>: input.<id>`): the refusal names the input. Filters on a
reference use `eq`/`ne`. Publishing refuses to change the `entity` of a reference that
already has values.
Reserved ids: `id`, `state`, `revision`, `created_at`, `updated_at`.

### Unique groups: values that may not repeat

`unique`: Groups of 1 to 8 fields whose values may not repeat across records, e.g. `[[employee, work_date], [code]]` (when all of a group's values are set; numbers compare as numbers, texts exactly, so `PC` and `pc` differ).
A group is a list of fields, or `{fields, where, message}`: with `where` (what it may hold: see [Conditions (`where`) by place](reference/summaries.md#conditions-where-by-place)), only records that meet it hold their values, so a record that stops meeting it (e.g. cancelled) frees its values and one that meets it again is refused if another took them; `message` replaces the default refusal. E.g.
`[[code], {fields: [employee, work_date], where: "item.state in ['draft', 'submitted', 'approved']", message: その日の勤怠はすでにあります}]`, or `{fields: [counterparty], where: "item.kind == 'NDA'"}` (a second NDA with the same counterparty is refused, other kinds repeat). Without `where`, every record counts: a cancelled record still holds its values.
The same fields may form another group with another `where`. Publishing refuses a new group, or a group whose `where` changed, that the existing data already repeats

### Files: `file` fields

```yaml
fields:
  - { id: receipt, name: 領収書, type: file, accept: [pdf], max_size: 5 }   # MB; default both kinds, 10 MB; 25 at most
```

A `file` field holds a file the person sent: `accept` is `pdf`, `image` (PNG, JPEG, WebP) or
`csv`, `max_size` is in MB. In expressions a file is only compared with `null` (attached or
not). Sending, attaching, downloading, a command's `file` input and the space limits:
[reference/documents.md](reference/documents.md#files-file-fields).

### Records are kept: history and `track`

Records are never deleted: there is no delete in the SDK or the spec. Retire a record with a
state (`cancelled`, `removed`). History keeps, for every change, the command (or direct edit),
the person, the time and the state, not the command's input. An entity's `track` (at
most 20 fields) adds the values of those fields before and after each write to the history:

```yaml
# entities/lease.yaml
track: [monthly_fee, months, manager]
```

`client.collection("lease").history(id)` then gives each change with `changes: [{field, name,
from, to}]` (only the tracked fields that changed). A field with `read` grants is shown only to
whoever sees it on the record now; to others it is left out of every change. Keep what is not a
field value (a reason) in a field or in a log entity an effect creates.

Only the tracked fields' values are kept, so track from the start the fields an audit asks
about (who changed what from what, and when): the fields a business decision rests on, such as
amounts, quantities, due dates, the person in charge and the counterparty. For example an
expense `track: [amount, spent_on, approver]`, a lease `track: [monthly_fee, months, manager,
vendor]`, a purchase order `track: [quantity, unit_price, due_on, supplier]`. Titles, notes and
descriptions are usually left out. A field's change is shown only between two versions that
both kept it: a version written before the field was tracked, or while it was not, shows no
change of it. `appbase check` and the publish check warn about (but do not refuse) an entity
with `states` and no `track`.

## The references

These parts are kept in `reference/` beside this document. Read one when the app needs it; almost
every app needs the first five.

- **Permissions** ([reference/permissions.md](reference/permissions.md)): grants, field `read`,
  the read budget, records a reader cannot read.
- **Rules and locks** ([reference/rules.md](reference/rules.md)): checks every write must pass,
  and a parent's state that stops every write.
- **Values worked out** ([reference/values.md](reference/values.md)): `formula`, `snapshot` and
  `computed` fields.
- **Expressions** ([reference/expressions.md](reference/expressions.md)): expressions,
  functions, `let`, `find` and sets (counts and sums over records).
- **Commands** ([reference/commands.md](reference/commands.md)): keys, effects and sequences,
  `each`, commands that create a record, limits, refusals.
- **Indexes, group summaries and conditions by place** ([reference/summaries.md](reference/summaries.md)).
- **What runs by itself** ([reference/automatic.md](reference/automatic.md)): `on_enter`,
  `notify` and triggers; jobs, TypeScript run on a schedule, are in [reference/jobs.md](reference/jobs.md).
- **Documents and files** ([reference/documents.md](reference/documents.md)): a command can have
  the server make a PDF (a quote, an invoice, a certificate) from a record and put it in a `file`
  field: a `generate` effect, a template in `spec/templates/` (what goes in, declared in YAML; how
  it looks, a design in [Typst](https://typst.app/docs/)) and a command with `via: generate` that
  receives the outcome. A template can make a CSV instead (`type: csv`). What goes in is read with
  the rights of the person who runs the command. A field with `read` grants cannot be read by
  `data`, `let` or `file_name` (the check refuses it): the file shows its values to everyone who
  can read the field it is put in. Other values go in as the runner sees them, like a value a
  command `set` copies: the rights list says which fields each command puts into a file. The
  reference also has the details of `file` fields (sending, attaching, downloading, space).
- **Dates, times and business days** ([reference/dates.md](reference/dates.md)): the date and
  time functions, fixed dates, `fiscalYear`, the `calendar` and the business-day functions.
- **Rules on sets without a parent** ([reference/set-rules.md](reference/set-rules.md)): a rule
  over the other records of a partition of its own entity (a borrower's loans), or over another
  entity's records (the months closed).
- **Connections to outside APIs** ([reference/connections.md](reference/connections.md)):
  declaring `connections`, `client.connections.request`, limits, refusals, who allows a
  connection (the tenant's outside-access policy and requests) and who stops an app, and what is
  guaranteed. Webhooks and a command's `send` (a bot) are in [reference/webhooks.md](reference/webhooks.md).
- **Screens** ([reference/screens.md](reference/screens.md)): several screens in one app (a screen
  for members and one for managers), who opens each, and how to build them.
- **The SDK** ([reference/sdk.md](reference/sdk.md)): the UI reads and writes only through
  `@appbase/sdk` (`createClient()`). A command is run with
  `client.commands.execute("approveExpense", { recordId, expectedRevision })`, one that creates
  its record with `client.commands.execute("addComment", { input: {...} })`; a list returns at
  most 500 records a call. The reference has lists and pages, summaries, files, notifications,
  the environment's properties, and what the platform owns (sign-in, sessions, who may open each
  environment).
