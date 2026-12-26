# Mutamonkey

[![CI](https://github.com/sqsiek0/mutamonkey/actions/workflows/ci.yml/badge.svg)](https://github.com/sqsiek0/mutamonkey/actions/workflows/ci.yml)
[![License MIT](https://img.shields.io/badge/license-MIT-247254)](LICENSE)
[![Node.js 24.14.1 or later](https://img.shields.io/badge/node-%3E%3D24.14.1-365d88)](package.json)

Mutamonkey checks whether your Monkey C tests catch changes in a Garmin Connect IQ app. It changes one expression at a time in a copy of your project, runs the test suite, and points you to changes that went undetected.

## Which test is missing?

Suppose a workout interval ends when the elapsed time reaches its duration. A test at 61 seconds passes in both versions of this 60-second interval.

```diff
- return elapsed >= duration;
+ return elapsed > duration;
```

At exactly 60 seconds the answers differ. This test catches the change.

```monkeyc
(:test)
function test_isDone(logger as Test.Logger) as Lang.Boolean {
    return Intervals.isDone(60, 60) && !Intervals.isDone(60, 59);
}
```

See the [implementation](examples/validation/source/Intervals.mc) and [tests](examples/validation/tests/IntervalsTest.mc). A change that passes every test is a *surviving mutant*. Check whether it changes behavior you care about before adding a test.

## Install the beta

Use Node.js 24.14.1 or later. To install the [GitHub release](https://github.com/sqsiek0/mutamonkey/releases/tag/v0.1.0-beta.1) in your project, run

```sh
npm install --save-dev https://github.com/sqsiek0/mutamonkey/releases/download/v0.1.0-beta.1/mutamonkey-0.1.0-beta.1.tgz
npx mmk --help
```

The package supplies both `mmk` and `mutamonkey`. The examples below use a source checkout because the package omits the test fixtures and example app.

## Try it without installing Garmin tools

Use Node.js 24.14.1 or later. Run these commands in a terminal.

```sh
git clone https://github.com/sqsiek0/mutamonkey.git
cd mutamonkey
npm ci --ignore-scripts
npm run build
node dist/cli.js plan --project examples/validation --sdk test/fixtures/sdk-stub/ConnectIQ/Sdks/stub-sdk
```

Look for `Mutants: 33 unique`. The bundled SDK stub supplies device definitions for planning. It cannot compile an app or run the simulator.

## Run a mutation study

Use a trusted project with passing native Connect IQ tests. The [example](examples/validation/README.md) uses the **venu441mm** device. Install its profile and the Connect IQ SDK. The [validation guide](docs/validation.md) describes the macOS setup tested with SDK 9.2.0. Linux CI uses a stub. A passing CI check does not verify simulator support on Linux or Windows.

Set `SDK` to your SDK installation directory and `KEY` to your DER developer key outside the repository. Run from the repository root.

```sh
node dist/cli.js run --project examples/validation --sdk "$SDK" --key "$KEY"
```

For your own project, replace the example path and pass `--device` with your installed profile, or use [the example configuration](examples/validation/mutamonkey.config.json). Start with `--limit 5` for a partial run. Each selected mutant can require a fresh build and simulator session. Use `node dist/cli.js run --help` for all options.

## Read the results

The following screenshots show the same small test fixture using recorded SDK output. Its five selected mutants illustrate several outcomes. The 33-mutant example above has a different score.

![CLI summary showing one surviving comparison in GoalBoundary.mc and a score of 75 percent](https://raw.githubusercontent.com/sqsiek0/mutamonkey/v0.1.0-beta.1/docs/images/terminal.png)

Open `report.html` in the printed run directory. Use `report.json` for automation. Treat the run directory as private because it includes project files.

![HTML report with outcome counts and the surviving change](https://raw.githubusercontent.com/sqsiek0/mutamonkey/v0.1.0-beta.1/docs/images/report.png)

The score counts killed mutants and confirmed timeouts as detected. The denominator also includes survivors. A mutant that fails to compile does not enter the score. Check the assessment status before comparing scores. See [reports and exit codes](docs/report.md) and [how the compiler source list is verified](docs/source-check.md).

## Mutation operators

| Group | Changes |
| --- | --- |
| Comparisons | Move a boundary or negate a comparison, including equality |
| Arithmetic | Swap addition and subtraction, swap multiplication and division, or replace remainder with multiplication |
| Logic | Swap AND and OR in symbolic and keyword forms |
| Booleans | Swap true and false |
| Optional Garmin checks | Use `--has-to-false` for symbol checks or [`--remove-null-guards`](docs/null-guard.md) to assume a non-null value |

See the [catalogue](src/mutation/catalogue.ts) for the exact replacements. Use [preview](docs/preview.md) to compare compiled programs or [device matrix](docs/device-matrix.md) to compare targets.

## GitHub Actions

[CI](.github/workflows/ci.yml) runs `npm run check` on pull requests and pushes to main when the repository is public. Private copies use manual dispatch. The check needs no signing key.

To annotate surviving mutants in your own project, generate a report for the exact PR revision in a trusted environment. Follow the [artifact and reusable workflow instructions](docs/github-annotations.md). Never expose a developer key to untrusted pull request code.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Glossary](GLOSSARY.md) · [Architecture](docs/architecture.md) · [MIT license](LICENSE)
