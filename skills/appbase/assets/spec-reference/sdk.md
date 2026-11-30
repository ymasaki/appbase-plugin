# AppSpec reference: the SDK (`@appbase/sdk`)

Part of the AppSpec description; the core is [../README.md](../README.md). The UI talks to the
platform only through `@appbase/sdk`. Which fields a list may be filtered on (also one step
through a reference) is in the core's
[Conditions (`where`) by place](summaries.md#conditions-where-by-place); what a list and a
record show to whom, in [Permissions](permissions.md).

```ts
import { createClient } from "@appbase/sdk";
const client = createClient();
const rows = await client.collection<Expense>("expense").where("amount", "gte", 5000).orderBy("amount", "desc").findMany();
const bare = await client.collection<Quote>("quote").computed(false).findMany();   // without computed fields
const page = await client.collection<Expense>("expense").orderBy("spent_on", "desc").limit(500).findPage();  // {records, next}
const more = page.next ? await client.collection<Expense>("expense").orderBy("spent_on", "desc").limit(500).after(page.next).findPage() : null;
const everything = await client.collection<Expense>("expense").where("state", "eq", "paid").findAll();  // every page, up to 10000 (for a CSV)
const one = await client.collection<Quote>("quote").get(id, { computed: false });
const byMonth = await client.collection("expense").summary("by_department_month").where("department", "eq", deptId).get();
await client.collection<Expense>("expense").create({ title, amount });
await client.commands.execute("approveExpense", { recordId, expectedRevision });
const notice = await client.properties.get("notice_text");   // string | undefined
const unread = await client.notifications.list({ unread: true });  // [{id, entity, record, title, body, created_at, read}]
await client.notifications.markRead("all");
const receipt = await client.files.upload({ entity: "expense", field: "receipt" }, fileInput.files[0]);
await client.collection("expense").create({ title, amount, receipt: receipt.id });
const href = client.files.url("expense", recordId, "receipt");
```

A list returns at most 500 records a call. `findPage()` also returns `next`, where the following
page starts (null when nothing more matched); pass it to `after(next)` with the same filters and
order. Each page applies the reader's rights and the filters as they are when it is read, in the
list's order (ties broken by id). In the order of `created_at` (which never changes; the
default) no record comes twice, and one created between two pages may be left out. In the order
of a field that can change, a record changed between two pages may come twice or be left out.
`findPage({ offset: n })` returns the page after the first `n` records (a page by number:
`offset: (page - 1) * 100` with `limit(100)`) and its exact `total`. It is only for a list an index
reads whole (see [Indexes](summaries.md#indexes-lists-that-read-only-the-rows-they-return)): no filter, or one `eq`/`in` on the first field of an index whose
last field is the list's order, read by someone with no row rule or one `{user}`,
`{user: <reference>.<field>}` or `{member}` rule on that field. Any other list, a page farther than
100,000 index entries, and `offset` with `after` are refused (422 `offset_unavailable`, 400).
`findAll({max})` reads every page (500 at a time; a record that comes twice is kept once) and fails when more than
`max` (default 10000) match, so a part is never taken for the whole; build a CSV on screen from it
with the fields the reader sees (`toCsv(records, columns)` and `downloadCsv(name, text)`, see
[A CSV the server makes](documents.md#a-csv-the-server-makes-type-csv)).

The SDK repeats a request by itself, for at most 30 seconds from the first send, when the
platform says it is not ready. While an environment is being published (staged, promoted or rolled
back), reads keep answering from the running version, and a write is refused before it runs with
`503` `publishing` (`Retry-After`, usually a few seconds); the SDK waits and sends the same write
again, so the app sees only a short delay. Only `publishing` is ever repeated for a write. A read
(`GET`) is also repeated after `429` `concurrency_limited`, `503` `control_unavailable`, `502`,
`504`, a `503` that is not JSON, and a failed connection. `searchPage` (a `POST` that only reads) is
also repeated after `503` `search_preparing` with `reason: "waking"`, while the search side wakes from
sleep; a `search_preparing` without that reason (an index still being built) is not. Each wait is the `Retry-After` seconds or
0.5 s doubling, never more than 4 s. Anything else, such as `query_timeout`, `409` or `422`, fails
at once. When the time runs out the same `AppBaseError` is thrown (a failed connection throws its
own error), and `publishing` shows the same busy notice as `concurrency_limited`. Do not add retry
loops around SDK calls, and keep a command's idempotency key stable if you send one yourself.

`client.properties` reads the environment's properties, which a tenant administrator (in the cloud, the
app owner) sets in the management console (staging and production each have their own). They are read-only
for apps and visible to every user of the app, so never put secrets in them.

`client.connections.request(id, {method, path, query?, json? | form? | text?})` asks the engine
to send a request to a connection declared in `spec/app.yaml`, with its secret value added; it
returns the outside service's `{status, body}` (`body` a UTF-8 string; a 4xx or 5xx is returned,
not thrown). The declaration, the path rules, the limits and the refusals are in
[connections.md](connections.md).

The platform owns login, sessions and the app/environment boundary. People sign in
with their AppBase account on the service site and open the apps shared with them;
who may open each screen of an environment (only people it is shared with, everyone in the
organization, or every account including guests) and which roles they get are set by
a tenant administrator (in the cloud, the app owner), not by the app. `client.users()` lists everyone who can open it (`413` past 1,000); `client.me().screens` lists the [screens](screens.md) they may open, when the engine has them. The UI never
passes tenant, app or environment ids, and is served with a CSP that blocks
outside scripts and requests (outside APIs go through `client.connections`).

`client.people` reads the same people as `client.users()` with their attributes (company,
department, employee number...), like a directory. A tenant administrator defines the attributes
and fills them in, by hand or from the company's HR system; the app only reads them, and only
the ones shown to members:

```ts
const { people, next } = await client.people.list({ limit: 100 }); // by id; `next` starts the next page
const everyone = await client.people.all();        // follows `next` for you
const boss = await client.people.get("tanaka");    // 404 for someone who cannot open the app
const shown = await client.people.attributes();    // [{ key: "department", label: "部署" }, ...]
const mine = (await client.me()).attributes;        // { department: "営業部", ... }
// everyone[0] = { id, name, roles, attributes: { department: "営業部" } }
```

- Values are strings; a person without a value has no key for it. Do not keep copies of them in
  records: read them when needed, they change when the company's systems change.
- A guest (someone outside the company) sees no one's attributes, only their own in `me()`.
- An attribute the administrator keeps for administrators only never reaches an app.
- The list has the same `413` past 1,000 as `client.users()`.
