# AppSpec reference: what runs by itself: on_enter, notifications, triggers

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when something must happen when a record enters a state, a notification must be sent, or a command must run on a schedule.

## Entering a state: `on_enter`

```yaml
# entities/corrective.yaml
on_enter:
  open:                                   # created (its first state) or moved back to open
    - update:
        ref: record.equipment
        when: "record.equipment.importance == 'A' && record.equipment.state == 'active'"
        to: suspended
  done: &resume                           # by any command or effect that completes it
    - update:
        ref: record.equipment
        when: "record.equipment.state == 'suspended' && data.corrective.filter(c, c.equipment == record.equipment && c.state == 'open').size() == 0"
        to: active
  cancelled: *resume
```

- Effects (`update`, `notify`; not `generate`, whose result needs a
  command) that run whenever a record of the entity enters a state, by any path: a command's
  `to`, an effect's `to`, or a create (a direct create from the UI or SDK, or a command that
  creates) into the first state. Staying in the same state does not run them.
- They run like a command with no input on the record, after the operation's own writes
  (the command's record and its effects), in the order the records entered, in the same
  transaction and with the rights of the person whose operation moved it (`via: command`
  grants serve them). `record` is the record as it is once it entered the state (with
  `record.state` that state); other records, and the sets it reads, are read as they are then,
  after the operation's own writes (the record that just completed is no longer `open`, so
  "no other open one" is `size() == 0`). Their history rows carry the name of the command that
  moved the record.
- A set it reads is `data.<entity>`, read with the rights of the person who moved the record,
  like any command (a record they cannot read: see [Records a reader cannot read](permissions.md#records-a-reader-cannot-read)). When the person may not read them all (a worker who
  completes only their own corrective), count with a computed field with `rows: all` on the
  parent (`record.equipment.open_count == 0`) instead; `all.<entity>` is not written here.
- An `on_enter` effect may not put a record into a state with its own `on_enter` (refused when
  the spec is checked): write that change in the commands that move the record there.
- One operation never changes the same record twice: an `on_enter` that would write a record
  the operation already wrote (the command's record, or the equipment its own effect changed)
  refuses the whole operation (`同じレコードを1つの操作で2回変更することはできません`). Put that
  change in one place.
- The rights list shows each (`是正処置が「完了」になるとき（どの経路でも、入れた人の権限で）: 設備を「稼働」にする`),
  and counts it as what the commands that move the record there do.

## Notifications: `notify`

```yaml
# commands/returnClaim.yaml
effects:
  - notify:
      users: [record.applicant]                    # people: user fields or inputs, a referenced record's user field, user
      roles: []                                    # and/or everyone holding these roles
      title: "'差し戻されました: ' + record.title"  # text expressions
      body: "'理由: ' + input.reason"
      email: true                                  # default; false: in the app only
```

- After the command's changes (in the same transaction), each person named is told who can
  open the app environment and read the record the notification is about **after** the
  command (their own `read` grants); others are left out, and the person who ran the command
  is never told, except the member a console trigger runs as (the schedule acted, not them).
  Nothing is written when the command fails.
- The notification is about the command's record, or with `each: {of: ...}` (like `create`)
  about each of those records (`item`), to the people `users` names for it (`users: [item.who]`).
- Like every expression of a command, `title` and `body` read the values **before** the
  command: a field this command's `set` changes is not seen (repeat the expression, or use
  `input`), and an empty field is `null` (`string(null)` fails the command: write
  `record.x == null ? '' : string(record.x)`). In a command that `creates` its record, they
  read `input` and fixed values (the new record has only its `id` there).
- `title` (100 characters) and `body` (2000) may read only the record it is about (`record`,
  or `item` with `each`) and only its fields without `read`, `input`, `user`, `today` and
  functions of these: a referenced record (`record.contract.title`), `let`, a set or
  `result` could hold what a recipient may not read, so the check refuses them. Copy a value
  you need into a field of the record first.
- `users` may also name the people of a set: a set ending in `.map(x, x.<user field>)`,
  only here: `users: ["data.member.filter(m, m.department == record.department && m.state == 'active').map(m, m.person)"]`
  (everyone in the department, each once, empty values left out; at most 200 people). `users` takes
  no `all.<entity>` itself; an `all.` value read through a `let` or in `when` can change who is told.
- At most 200 people per expanded notification (one per target record when `each` is used) and
  500 cumulative recipients across the whole operation including `on_enter` (at most 5 `notify`
  effects per command; checked before filtering out recipients who cannot read the record, with
  the same person counted once per notification). These bounds limit notification and mail-outbox
  writes alongside their indexes and other writes in the same transaction; the transaction limits
  in [Limits of indexes and reads](summaries.md#limits-of-indexes-and-reads) still apply, and daily
  mail volume is bounded separately at 1,000/day. More refuses the whole command with 422
  (`通知の宛先が多すぎます（200人まで）` or `1つの操作で通知できるのは500人までです`), saving nothing.
- In the app: `client.notifications.list()` (SDK). A notification shows only while its
  reader can still read the record and its text reads nothing hidden now (a field that got
  `read` later hides old notifications that used it).
- By mail: sent after the command commits, from `notify@appbase.work`, as plain text with the
  app's address, to the address the person confirmed when signing in; retried up to 5 times,
  given up after 24 hours (it may arrive twice, rarely). It is not sent if, by then, the
  person cannot read the record. At most 1000 mails a day per app environment. The local
  engine sends nothing: the console's mail log shows each message it would send.
- For a due date (expiring in 30 days, a reminder 3 days before), run a command with
  `notify` from a trigger every day, with `where: "item.end_on <= addDays(today, 30) && item.notified_on == null"`,
  and set `notified_on` in the command (see [Running on a schedule](#running-on-a-schedule-triggers)).

## Running on a schedule: triggers

```yaml
# spec/app.yaml
triggers:
  - { id: remind_expiry, name: 満了30日前の通知, command: notify_expiry, every: { time: "09:00" },
      where: "item.end_on <= addDays(today, 30) && item.notified_on == null" }
```

A trigger runs its command once on every record of the command's entity that `where` picks,
on the schedule `every` (written as a [job](jobs.md)'s, Japan time). `where` is written as a
group summary's (fixed comparisons of stored fields joined by `&&`, with `today`, `now` and
functions of them, worked out when it runs; see [summaries](summaries.md)); `input`
(optional) gives the command's input as fixed values. At most 10 triggers. Each run goes
through the same checks as a click, as the app itself: it holds every role of the app, as the
app owner does, but is no person. So a command whose `allow`, `requires` or effects read
`user`, whose written entities have `rules` that read `user`, that puts the one running it into
a `user` field, or that reads its entity only through `{user: ...}` rows cannot be a
trigger's, nor one with `creates` or `via` (`appbase check` says which). The console pauses a
trigger, runs it now and lists its runs. Triggers made in the console before, as a member
chosen there, still run; the console writes one out as YAML. When more records match than one run
takes (100 in the cloud, 500 locally), the run does nothing and is recorded as failed: narrow
`where`. Keep the time condition in the command too (`from`, and `requires` such as
`record.due_on < today`), so a record that is not due yet is refused and left as it is: such a
record counts as skipped, not failed. A record a rule or a lock stops still counts as
failed (it may need someone to act): when a state makes the command pointless (the procedure
was closed), say it in the command's `from` or `requires` too, so such records are skipped.
A trigger is told nothing by the command's `notify` (it has no address); a member a console
trigger runs as is told like anyone else (they did not act; the schedule did).
