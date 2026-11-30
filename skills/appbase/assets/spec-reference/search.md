# Full-text search

An entity opts into copying specified text to the platform's search index:

```yaml
search:
  fields: [title, body]
  analyzer: ja
```

Declare 1–4 distinct, stored `text` fields, each with a positive `max_length`.
The sum of `max_length × 4` must not exceed 131,072 bytes. Computed, formula,
snapshot, file, system and related fields cannot be indexed. At most 8 entities
per app declare search. Other apps and `contains` filters keep their existing meaning.
The platform chooses the provider, version, network and index names; apps cannot set them.

```ts
const page = await collection<Report>("report").searchPage({
  text: "東京 図書館",
  fields: ["title", "body"],
  limit: 20,
});
// Pass page.next as after to searchPage with the same text and fields.
```

`fields` is a nonempty subset of the declared fields. Each must be visible to
the reader on every readable row and state. Row rights still apply. `text` is
1–512 UTF-8 bytes; control characters and text with no analyzed words are rejected.
`limit` defaults to 20 and is at most 100. List filters, order, counts and computed
options cannot be combined with search. Each page returns `records`, `next`, and
`mode: "full_text" | "contains"`. Results are ordered by record ID, without scores,
snippets or hit counts. Pages read current data and rights rather than a cross-page snapshot.

`full_text` uses Japanese word analysis and AND across the words in the selected
fields. It does not promise substring, typo or kana/kanji equivalence. Indexing
is asynchronous: new or edited records may be absent until the new version is visible.
Only IDs and revisions authorized by the current DSQL read are eligible; records
and visible fields are read again from the database before returning them.

While building, failed or not configured, `contains` matches the entire input as
a substring in any selected field. This differs from word matching. The fallback
is available only for tables of at most 1,000 rows and 1 MiB; larger tables report
preparing/unavailable rather than searching part of the table. The initial full-text
release supports at most 120,000 readable rows and 16 MiB of ID/revision scope per
request. It rejects a larger scope before applying the search text.

In the cloud the search side sleeps when no one has used it for a while. The first search
after that may answer `503 search_preparing` with `reason: "waking"` and `Retry-After` while it
wakes (usually 10–30 seconds); a small `format: 0` table answers with `contains` meanwhile.
`searchPage` waits and sends the same request again by itself, so do not add a retry loop.
Opening an app that declares search starts waking it before the first search.

The management console shows the build and synchronization status. Apps do not
manage the index or receive index credentials. Local development needs an explicitly
configured OpenSearch instance with the platform's Japanese analyzer; SQLite FTS
is not a substitute for these semantics.
