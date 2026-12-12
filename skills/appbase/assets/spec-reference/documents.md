# AppSpec reference: documents and files

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app
attaches files, or has the server make a PDF or a CSV. What may go into a document (fields with
`read` grants) is in the core's
[The references](../README.md#the-references).

## Files: `file` fields

```yaml
fields:
  - { id: receipt, name: 領収書, type: file, accept: [pdf], max_size: 5 }   # MB; default both kinds, 10 MB; 25 at most
rules:
  - { expr: "next.amount == null || next.amount < 30000 || next.receipt != null", message: 3万円以上は領収書を添付してください }
```

- `accept`: `pdf`, `image` (PNG, JPEG, WebP), `csv` (without `accept`: PDFs and images, never a CSV; an uploaded CSV is only checked for a NUL in its first 4 KB). A command's `input` may be `type: file`
  too (`set: { scan: input.scan }`).
- Send a file with `client.files.upload({entity, field} or {command, input}, file)`: it
  is checked (size, SHA-256, and that a PDF or an image really is one) and returns
  `{id, name, size, type}`. Put the `id` in the field (create, update or a command's input)
  within a day; files never attached are removed after 24 hours.
- A file is attached once, by the person who sent it, to a field whose `accept` and
  `max_size` it fits (also when it came through an input with wider limits); otherwise the
  write is refused. Records show the field as `{id, name, size, type}`.
- In expressions a file is only compared with `null` (attached or not); lists filter it with
  `eq`/`ne` `null` only.
- Download with `client.files.url(entity, recordId, field)`: always as a download, for
  people who can read the record and the field (`read`) now. Someone who may not see the field
  gets the same 404 as for an empty one (`<field>にファイルはありません`).
- Space: 20 files sent and not attached per person, 5 GB per app environment.

## Documents the server makes: `templates` and `generate`

A command can have the server make a PDF (a quote, an invoice, a certificate) from a record
and put it in a `file` field. What goes in is declared in YAML and read with the rights of
the person who runs the command; how it looks is a design you write freely in
[Typst](https://typst.app/docs/), beside it.

```yaml
# spec/templates/quote_sheet.yaml
id: quote_sheet
name: 見積書
type: pdf                       # pdf or csv
entity: quote                   # the record it is about: record
design: quote_sheet.typ         # spec/templates/quote_sheet.typ
assets: [logo.svg]              # spec/templates/assets/logo.svg (PNG, JPEG, SVG, or a PDF form)
file_name: "'見積書_' + record.number"      # .pdf is added
let:
  subtotal: "data.quote_line.filter(l, l.quote == record.id).map(l, l.amount).sum()"
data:                           # what the design reads as data.<name>
  number: record.number
  customer: record.customer.name
  issued_on: today
  subtotal: let.subtotal
  lines:                        # a list of rows: the range of an each, in an order
    each: { of: quote_line.quote, states: [active], order: [{ field: line_no }] }
    values: { item: item.item, quantity: item.quantity, amount: item.amount }
```

```typst
// spec/templates/quote_sheet.typ
#import "/appbase.typ": data, yen, number, date
#set page(paper: "a4", margin: 18mm)
#set text(font: "BIZ UDPGothic", size: 10pt, lang: "ja")
#grid(columns: (1fr, auto), text(size: 20pt, weight: "bold")[御見積書], image("/assets/logo.svg", width: 30mm))
#data.customer 御中 #h(1fr) 見積番号 #data.number（#date(data.issued_on)）
#table(columns: (1fr, auto, auto), table.header(repeat: true, [品名], [数量], [金額]),
  ..data.lines.map(l => (l.item, number(l.quantity), yen(l.amount))).flatten())
#align(right)[小計 #yen(data.subtotal)]
```

```yaml
# commands/issueQuote.yaml
effects:
  - generate: { template: quote_sheet, then: attachQuoteSheet }
# commands/attachQuoteSheet.yaml
id: attachQuoteSheet
name: 見積書を付ける
entity: quote
via: generate
allow: [{ role: sales, rows: { user: owner } }]
from: [issuing]
to: [{ state: issued, when: result.ok }, { state: draft }]
set: { sheet: result.file }                    # a file field with accept: [pdf]
```

The template:

- `data` values are expressions (`record`, references, `let`, sets, `today`, `now`, `user`,
  `fn.*`; not `input` or `result`) or lists of rows (`each`: `of`, `key`, `states`, `where`
  like an effect's `each`, and `order`: up to 3 `{field, desc}`, default the order records were
  created; `values`: expressions reading `item`). Text, numbers, true/false and `null` reach
  the design as they are; dates as `'2026-11-11'`; select, user and reference fields as their
  stored value (write `record.customer.name` for a name). A file field cannot go in.
- What may be read into a file (no field with `read` grants; other values as the runner sees
  them): see the core's
  [The references](../README.md#the-references).
- The design reads `data` and the helpers `yen(n)` (`¥1,234`), `number(n, digits: 2)`
  (`1,234.5`), `date(d)` (`2026年11月11日`) and `date_time(d)` from `/appbase.typ`, and its
  images as `/assets/<name>`. Fonts: `BIZ UDPGothic` (regular and bold) and `BIZ UDPMincho`.
  Nothing else can be read: other files, packages (`@preview/...`), plugins and today's date
  (pass it in `data`). Values are data, never markup: a `#` or `$` in a value is printed.
- `appbase check` checks the design's syntax and renders it with sample values (texts,
  numbers, three rows), reporting an error with its line. The cloud checks the syntax only.
- A form made elsewhere (Word, Excel, Illustrator: export it to PDF) can be an asset too
  (`assets: [form.pdf]`): lay it under each page and print the values on it by position:

  ```typst
  #import "/appbase.typ": data, date
  #set page(paper: "a4", margin: 0mm, background: image("/assets/form.pdf"))
  #set text(font: "BIZ UDPGothic", size: 10pt)
  #place(dx: 42mm, dy: 40mm)[#data.name]          // where the form's 氏名 line is
  #place(dx: 150mm, dy: 22mm)[#date(data.applied_on)]
  ```

  The form itself does not change: its text cannot be replaced and its fill-in fields are not
  filled (print on top of them). A PDF with several pages: `image("/assets/form.pdf", page: 2)`.
  Keep the PDF small (fonts embedded as subsets, no photos): one PDF may use the whole 384 KB.
- Limits: 20 templates, design 64 KB, 10 images of 128 KB each (a PDF form up to 384 KB),
  all designs and images together 384 KB; 100 `data` names, 5 lists of 20 values (5 `find`s and lists), 300 expressions, 10 sets.

What happens:

- `generate` (`template` of the command's entity, optional `when` and `then`) works out the
  values in the command's transaction, from the records **before** the command, with the
  runner's rights (a record or a field they cannot read refuses the command, like any expression;
  only a set `all.<entity>` counts such records), and saves them as a job; nothing is made if the
  command fails. A list has at most 1000 rows (more refuses the command with 422, saving nothing,
  same memory and time bound as [Sets](expressions.md#sets-counting-and-adding-up-records)); one
  text at most 10,000 characters, all values 512 KB.
- After the commit the server renders the design in a process of its own (30 seconds,
  512 MB, 200 pages, a PDF of 10 MB, 4 MB in the cloud), keeps the PDF as a file of the
  runner (`ready`, like an uploaded one) and runs `then` as the same person with their current
  rights. Locally this takes a moment; in the cloud up to about a minute.
- `result` in the `via: generate` command: `result.outcome` (`ok`; `failed`: the design failed
  or a limit was reached; `refused`: the day's limit), `result.ok`, `result.file` (the file,
  for `set` into a `file` field, or `null`), `result.error` (a short reason people may read;
  the design's error with its line is shown to admins only). Every outcome reaches `then`, so
  a record waiting in `issuing` can go back. `then` is not run when the app was published
  again meanwhile, when the person can no longer open the app, or when the job was not
  rendered within a day.
- The file is attached by `then`'s `set` with the usual checks (its owner is the runner, the
  field's `accept` and `max_size`, once); a file never attached is removed after 24 hours.
  Writing back the file a field already holds is not attaching it again, so
  `sheet: "result.ok ? result.file : record.sheet"` keeps the last document when making a new
  one fails (`result.file` alone empties the field then).
- A `via: generate` command cannot be run from the UI, a trigger or another result; it has no
  `input` and does not create its record. A command has at most 2 `generate` effects; they
  cannot be in an `each` (issue many documents with a trigger running the command per record).
  A `then` chain has at most 3 commands after the first, no cycle.

### A CSV the server makes: `type: csv`

For data another system reads (a payroll import, an audit ledger, a month's totals), a template
can make a CSV instead: no design, just the records and the columns. Everything else is as for a
PDF: the same `generate` and `via: generate`, the same rights (the runner's, before the
command), the same 1000 rows and checks, the same rights list (`CSV「…」を作り…`).

```yaml
# spec/templates/quote_lines_csv.yaml
id: quote_lines_csv
name: 見積明細CSV
type: csv
entity: quote
file_name: "'見積明細_' + record.number"   # .csv is added
each: { of: quote_line.quote, order: [{ field: line_no }] }   # one line each
columns:                                   # 1 to 50, in this order
  - { header: 見積番号, value: record.number }
  - { header: 品名, value: item.item }
  - { header: 金額, value: item.amount }
encoding: utf-8                            # utf-8 (with a BOM, the default) or shift_jis
# the field: { id: lines_csv, name: 明細CSV, type: file, accept: [csv], editable: false }
```

- `value` is an expression reading `item` (the row), `record`, `let`, `today`, `now`, `user`;
  `header` is 1 to 100 characters. A `csv` has no `design`, `assets` or `data`.
- The file: a header line, then a line per row, each ended by CRLF; a field with a comma, a
  quote or a line break is quoted (`"` doubled); `null` is empty; numbers as they are. A text
  that a spreadsheet would read as a formula (its first character, after spaces, is
  `= + - @`, a tab, CR, LF or a full-width `＝ ＋ － ＠`) gets a leading `'` (a negative
  number does not). This guards the file opened as it is, not one edited and saved again.
- `shift_jis` (Windows-31J) for a system that needs it: a character it cannot hold fails the
  file (`result.ok` false, `result.error` with the line), never replaced.
- The rows and text limits refuse the command like a PDF's; a failure once making the file
  (encoding, size) reaches `then`. A CSV is made by the server's worker, not in a renderer.
- On a screen, `toCsv(await client.collection("x").findAll(), columns)` from `@appbase/sdk`
  writes the same CSV (UTF-8, up to 10,000 records) and `downloadCsv(name, text)` saves it.
  Use a template when the file must be what the server read (a record of what was sent), be
  kept on the record, or be Shift_JIS.
- At most 100 jobs waiting per app environment (more refuses the command), 1000 files made
  and 2000 renders started (failed ones and retries too) a day; past them a job is `refused`
  and `then` still runs. Files count against the same space as uploads.
