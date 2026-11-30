# AppSpec reference: rules on sets without a parent

Part of the AppSpec description; the core is [../README.md](../README.md). A rule may read sets
of records ([Rules](rules.md#rules-checks-on-every-write)). The core describes a rule on the
record's children (the usual way to limit the number or the total of records: write the rule on
the parent entity). This reference describes the two other kinds of set: the other records of a
partition of the rule's own entity (siblings), and another entity's records. What the core's
Rules section says of every rule reading a set (when it is checked, whoever writes, concurrent
writes, the limits, publishing a new rule on a partition) holds for these as it is written there.

```yaml
# entities/loan.yaml: siblings in a partition (a borrower's loans)
rules:
  - { expr: "all.loan.filter(l, l.borrower == next.borrower && l.state == 'lending').size() <= 3", message: 同時に借りられるのは3件までです }
# entities/expense.yaml: another entity's records (the months closed)
rules:
  - { expr: "next.spent_on == null || !all.period.exists(p, p.month == yearMonth(next.spent_on) && p.closed == true)", message: 締めた月の経費は変えられません }
```

- **Siblings** (`all.E` on the rule's own entity E): checked on the partition each write
  leaves the record in, which is right only when a record leaving cannot break the rule. So
  the whole rule compares the number of records (`size()`), the sum of a field with `min` 0
  or more, or its greatest value with a fixed bound (`<=`, `<`; or `>=`, `>` with the bound
  first); the keys are `e.<field> == next.<same field>` or fixed values, the rest of the
  condition reads only the records and fixed values, and the rule has no `when` or
  `except`. Anything else (a bound from a field, a least count, a negative sum) is refused:
  write it on the partition's parent entity as a rule on its children. A key may be any stored
  field, a reference too (`l.employee == next.employee`).
- A condition that compares two records of the set with each other (two periods that
  overlap: `l.start_on <= next.end_on && l.end_on >= next.start_on`) can be written neither
  here nor as a rule on the parent's children (a set's condition cannot hold another set).
  No form checks it on every path: check it in the `requires` of the commands that set the
  dates (`!data.leave.exists(l, l.employee == record.employee && ...)`), and make the dates
  `editable: false` so that only those commands write them.
- **Other sets** (another entity's records, not its children): checked only when this
  record is written: closing a month does not check the expenses already in it.
