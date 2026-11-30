# AppSpec reference: jobs: TypeScript that runs on a schedule

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when work on
a schedule needs more than one command over matching records: open this month's record, write
the month-end stock, remind those with no report. One command over matching records is a trigger
([automatic.md](automatic.md#running-on-a-schedule-triggers)).

```yaml
# spec/app.yaml
jobs:
  - { id: open_month, name: 月を開く, code: server/jobs/open_month.ts, every: { month_day: 1, time: "00:10" } }
```

| key | meaning |
|---|---|
| `id` | lowercase identifier (`a-z`, `0-9`, `_`, starting with a letter), at most 40 characters, not repeated |
| `name` | display name, shown in the management console |
| `code` | a `.ts` file under `server/jobs/`; it may import other files of the app and packages |
| `every` | Japan time, one of: `{minute}` every hour (`0`–`59`); `{time: "09:00"}` every day; `{day: weekdays, time}` Monday to Friday (holidays not skipped); `{day: mon, time}` weekly (`sun`–`sat`); `{month_day, time}` monthly (`1`–`31`; a shorter month runs on its last day) |

At most 10 jobs. The app owner chooses, per environment in the management console, the member a
job runs as; a job with no one chosen does not run. What its `client` does is what that member's roles
allow, through the same checks as a click (the rights screen shows it). The console pauses a
job, runs it now and lists its runs.

```ts
import { defineJob } from "@appbase/sdk/job";

export default defineJob(async ({ client, today }) => {
  const month = today.slice(0, 7);
  const [open] = await client.collection("period").where("month", "eq", month).limit(1).findMany();
  if (!open) await client.commands.execute("open_period", { input: { month } }); // period: `unique: [[month]]` refuses a second, `indexes: [[month, created_at]]` serves the read
  return { done: true };
});
```

The function gets `client` (the UI's reads, `commands.execute`, permitted creates and updates,
`properties` and `users`; not `connections`, files or sign-out; send calls one at a time),
`today` (`YYYY-MM-DD`, Japan time), `cursor`, `remaining()` (milliseconds), `budget()` (API calls
left) and `log(text)` (64 KiB a run, kept in the run's history). It returns `{ done: true }`, or
`{ continue: "<up to 1 KiB>" }` to run again a minute later with that `cursor`; a release or
rollback drops the cursor.

**Limits.** A run has 120 seconds, 512 MB and 2,000 API calls (returning the result is not
counted). An environment starts 30 runs a day, scheduled, continued and run now together (runs of
several jobs claimed at the same moment may pass it by a few); a run past that is skipped and recorded. One run of a job at a time; bundled code up to 1 MiB.
In the cloud the code reaches the app's API only: no internet, other services or other runs' files. A run
stopped at a limit is recorded as interrupted, keeps the commands that already succeeded and is
not retried: let the next run pick up (a `unique` that refuses what was written, or `continue`).
Keep rules in commands, never only in a job: screens do not go through it.

**Locally** jobs are not isolated, so `appbase serve` never runs them. `appbase job emulate`
runs them on schedule while it is open; `appbase job run <app> <job>` runs one now. Both call
the same API with the same time, call and daily limits (not the memory limit) and say first that
the code runs with your Mac's rights.
