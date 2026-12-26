# Removing `null` guards

Enable `--remove-null-guards` with `plan`, `preview`, or `run` to add the `NullGuardRemoval` operator from the `garmin` group. You can combine this flag with `--has-to-false`.

Each mutant replaces one comparison in an `if` or `else if` condition. The comparison must have exactly one operand that is the `null` literal. The operator uses the result that the comparison would produce for a non-`null` value, regardless of operand order.

| Condition | Mutated condition |
| --- | --- |
| `if (value == null)` | `if (false)` |
| `if (!(null == (value)))` | `if (!(false))` |
| `if (value != null && ready())` | `if (true && ready())` |
| `if (ready() or null != value)` | `if (ready() or true)` |

The operator searches comparisons in the condition and beneath `!`, `&&`, `||`, `and`, and `or`. It replaces the entire comparison, including parentheses around operands, so it also skips evaluating the checked value. The rest of the expression keeps its order and short-circuit rules. For example, in `true && ready()`, `ready()` may run even when the checked value was `null`.

The operator skips comparisons in call arguments inside conditions, in loops, in ternary operators, and outside `if` conditions. It also skips comparisons containing comments and declarations excluded from mutation, including `(:test)`.

## Verify with the Connect IQ SDK

These commands require macOS with an active Connect IQ SDK and the `venu441mm` profile.

```sh
npm run build
node --test test/sdk/null-guard.sdk.ts
```

The test adds [GuardResult.mc](../test/fixtures/null-guard/GuardResult.mc) and its native test to a copy of the `catalogue-covered` project. For the `value == null` → `false` mutant, it expects a fresh PRG, confirmed program delivery to the simulator, and a `Killed` state after the `distinguishesNull` test returns `FAIL`. `SKIP` means the required environment is unavailable.

The following commands save compilation evidence from a project copy. Set `SDK` to the SDK installation path and `KEY` to the DER developer key path.

```sh
project=$(mktemp -d)
cp -R test/fixtures/catalogue-covered/. "$project/"
cp test/fixtures/null-guard/GuardResult.mc "$project/source/"
cp test/fixtures/null-guard/GuardResultTest.mc "$project/tests/"
node dist/cli.js preview --project "$project" --sdk "$SDK" --key "$KEY" \
  --scope source/GuardResult.mc --remove-null-guards --json
```

`plan.json` in the directory reported by `preview` contains the default `==` → `!=` replacement and the optional `value == null` → `false` replacement. A `sha256: null` result means the compiler rejected the mutant. The `evidence` field points to the directory containing `compile.json` and compilation logs. If removing a `null` check violates the project's type narrowing rules, `run` records the rejected mutant as `CompileError`. Tests run only after a fresh PRG is produced.
