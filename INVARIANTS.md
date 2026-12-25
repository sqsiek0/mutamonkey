# Report invariants

1. Count each planned mutant once, regardless of record order or retries. A missing verdict leaves a selected mutant `Pending`. Other mutants keep `Ignored` or `NotRun(limit)` from the plan.
2. Always compute the percentage as `100 × (Killed + Timeout) / (Killed + Timeout + Survived)`. An invalid run or a zero denominator gives no score. A partial score is provisional.
3. Never count a deadline without evidence that a test started as a detection. A passing control baseline alone cannot establish a `Timeout`.
4. Preserve the recorded exit code and interruption when rebuilding a report. Reuse the assessment only if the verdict counts agree. Otherwise recount the available states, keep invalid runs invalid, and omit the threshold check.
