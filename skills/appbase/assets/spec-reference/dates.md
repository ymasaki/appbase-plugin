# AppSpec reference: dates, times and business days

Part of the AppSpec description; the core is [../README.md](../README.md). Read this when an app
works with dates, times, fiscal years or business days. The core describes `today` and `now`
([Expressions](expressions.md#expressions)), `fiscal_year` and `calendar` in `app.yaml`
([app.yaml](../README.md#appyaml)), and the `datetime` and `time` field types
([Entity](../README.md#entity)).

## Date and time functions

Functions of expressions, written and failing like the others
([Expressions](expressions.md#expressions)):

- `addDays(date, whole days ±36500)` `daysBetween(a, b)` (b − a in days)
  `year(date)` `month(date)` (1-12) `day(date)` (1-31) `dayOfWeek(date)` (0 = Sunday to
  6 = Saturday, like JavaScript's `getDay`) `addMonths(date, whole months ±1200)` (a day the
  month does not have moves back to its last day: January 31 plus one month is February 28,
  or 29 in a leap year) `endOfMonth(date)` (the month's last day) `yearMonth(date)` (`'2026-04'`;
  a datetime too) `monthsBetween(a, b)` (the whole months from `a` to `b`, negative when `b` is
  before: the most `n` with `addMonths(a, n)` not past `b`, so January 31 to February 28 is 1)
  `overlapMinutes(start1, end1, start2, end2)` (the minutes two spans share, 0 when they do not
  meet; four datetimes or four times).
- `date('2026-04-01')` is a fixed date: its argument must be a text literal written
  `YYYY-MM-DD`, and `appbase check` refuses a day that does not exist (`date('2026-02-30')`)
  or anything computed (`date(input.text)`). Date functions read nothing but their arguments,
  so a function's body can use them; like the other functions, they fail on `null`.

## Dates, times and business days

```yaml
# app.yaml
fiscal_year: { start_month: 4 }
calendar:
  holidays: japan                                    # the national holidays of Japan; left out: none
  closed: ['12-29', '12-30', '12-31', '01-02', '01-03', '2026-08-14']   # every year, or once
  weekends: [sat, sun]                               # the default; 0 to 2 days
```

- A command's `datetime` and `time` inputs are put in the stored form before any expression
  reads them, so `input.at <= datetime('2026-04-01T09:00')` holds the same for `2026-04-01T09:00`
  and `2026-04-01T00:00:00Z`.
- `now` is the time in Japan to the minute (`datetime`; `{field, expr: "now"}` in a `set`).
  The record times the
  platform keeps (`created_at`, `updated_at`, the history's `at`) stay UTC in RFC 3339 with
  milliseconds (`2026-11-10T00:30:00.000Z`): show them in Japan time on screen.
- `addMinutes(dt, n)` (whole minutes, ±52,560,000), `minutesBetween(a, b)` (b − a in minutes,
  two datetimes or two times: `minutesBetween(time('09:00'), record.start)`), `date(dt)` (the
  date of a datetime), `time(dt)` (its time of day), `time('09:30')` and
  `datetime('2026-04-01T09:30')` (fixed values, text literals only), `datetime(d, t)` (a date and
  a time of day). `year` `month` `day` `dayOfWeek` take a datetime too. `<` `>` compare datetimes
  and times.
- `fiscalYear(date)` is the fiscal year of a date or datetime (needs `fiscal_year`).
- `isBusinessDay(d)`, `addBusinessDays(d, n)` (the business day `n` business days after `d`,
  before it when negative; `n` from −366 to 366; with 0, `d` itself when it is a business day,
  else the next one) and `businessDays(from, to)` (the business days from `from` to `to`, both
  included; 0 when `to` is before `from`; at most 3,660 days). A day off is a `weekends` day, a
  holiday of Japan with `holidays: japan` (the national holidays act's rules, with substitute
  holidays and the days between two holidays; the equinoxes by the usual formula; updated with
  the platform if the act changes), or a `closed` day (at most 100). Without `calendar`, Saturday
  and Sunday are the days off. They work for 1980 to 2099 (the dates given and the days reached); outside it they cannot be worked out
  (and fail like any expression). With at most two weekend days and 100 closed days, 366
  business days are always reached within about three years.
- The business-day functions work in commands (`requires`, `set`, `let`, effects) and `rules`,
  not in `formula` or `computed` fields (a platform update of the holidays would change values
  already stored or shown). For a deadline counted in business days (shown as overdue, chased
  by a trigger), store the date when the record is submitted
  (`set: { due_on: "addBusinessDays(today, 3)" }`) and compare it with `today`
  in a computed field (`record.due_on < today`) or a trigger's filter (`due_on lt {{today}}`).
- Expressions read records as they are now. A record dated in the past (a slip entered a week
  late) is checked against today's stock, prices or states, not those of its date; nothing
  keeps the values of a past day unless the app stores them (a per-period record, a
  `snapshot` field).
