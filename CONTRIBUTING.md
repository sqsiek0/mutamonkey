# Contributing to Mutamonkey

For a bug, include a small synthetic Monkey C project or a failing test. For a new operator, show the original expression, its replacement and a test that distinguishes them. Follow the [security policy](SECURITY.md) for sensitive reports.

## Check a change

Use Node.js 24.14.1 or later, npm, Git, Bash, zip, unzip and a working ps command. Use a branch based on main.

```sh
npm ci --ignore-scripts
npm run check
```

The check runs TypeScript, the English source check and tests against the built CLI. The tests use a stub SDK and recorded tool output. Unset NO_COLOR if your shell forces color off. Run process tests in an environment that allows ps.

Add a regression test through the CLI for behavior changes. Keep generated recordings in the temporary test directory. Update the relevant [guide](docs/architecture.md). Explain the behavior change and list what you tested in your pull request.

## SDK changes

For compiler or simulator changes, also run the [validation project](examples/validation/README.md) and the SDK suite on a Mac with the required device definitions installed.

```sh
MUTAMONKEY_REQUIRE_SDK=1 npm run test:sdk
```

Report skipped checks explicitly. Never commit signing keys, run directories or unredacted logs.
