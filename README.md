# Mutamonkey

Mutamonkey checks whether your Monkey C tests catch changes in a Garmin Connect IQ app. It changes one expression at a time and runs the tests. A surviving mutant shows a change that the tests missed.

## Try the example

Use Node.js 24.14.1 or later. Run these commands from the repository root to inspect the mutation plan with the bundled SDK stub.

```sh
npm ci
npm run build
node dist/cli.js plan --project examples/validation --sdk test/fixtures/sdk-stub/ConnectIQ/Sdks/stub-sdk
```

For a full run, install the Connect IQ SDK and the device profile listed in the [example](examples/validation/README.md). Set `SDK` to the SDK directory and `KEY` to the path of your developer key. Keep the key outside the repository.

```sh
node dist/cli.js run --project examples/validation --sdk "$SDK" --key "$KEY"
```

See the [report guide](docs/report.md) for how Mutamonkey counts surviving mutants and handles incomplete runs.

## Development

Run `npm run check` for type checks and tests with a simulated toolchain. See the [validation guide](docs/validation.md) for tests with the Garmin SDK. The detailed guides are in Polish.
