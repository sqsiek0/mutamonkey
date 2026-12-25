# mutamonkey

Narzędzie CLI do testów mutacyjnych projektów Monkey C (Connect IQ). TypeScript na Node.js 24: źródła w `src/`, build w `dist/`. Repo nie ma CI, więc zmianę sprawdza lokalne `npm run check`.

## Komendy

| Komenda | Co robi |
| --- | --- |
| `npm run check` | typecheck, `check:english` i `npm test`; uruchom przed każdym PR |
| `npm test` | buduje CLI i uruchamia `test/**/*.test.ts` na atrapie SDK |
| `npm run test:sdk` | wolne testy `test/sdk/*.sdk.ts` na prawdziwym SDK i symulatorze; pomijane bez SDK |
| `npm run measure:validation` | pomiar czasu pełnego przebiegu na `examples/validation` |

## Zasady

- Narzędzie mówi po angielsku: w `src/`, `scripts/` i `test/**/*.ts` nie ma polskich liter.
- Testy uruchamiają zbudowane CLI jako proces (`runCli` z `test/helpers/cli.ts`) na kopii fixture'a i sprawdzają kod wyjścia, stdout, stderr oraz pliki.
- Testy nie importują funkcji z `src/` poza typami (zasada niżej) z dwoma nazwanymi wyjątkami. `test/toolchain-process.test.ts` testuje granicę procesów (`src/toolchain/process.ts`) bezpośrednio na zwykłych procesach (`sh -c`, `node -e`), bo ubijanie drzewa i surowe bajty nie mają innego seamu. `test/attempt-decision.test.ts` sprawdza decyzję o próbie dla każdej kombinacji wyniku wysłania programu (linii wypisanej przez SDK `shell` i jego kodu wyjścia), zakończenia klienta testów, sygnału przebiegu i miejsca, w którym można ubić launcher (punkty ucięcia daje prawdziwy skrypt z `testClientFiles` uruchomiony w bash z pułapką `DEBUG`), na prawdziwych `readPushLog`, `readSettledPushLog`, `interruptedBy`, `classifyMutant` i `judgeBaseline`, bo tabela decyzji nie ma seamu w CLI, który sięga każdej kombinacji. Test wymaga `bash` w `PATH`.
- Testy ubijania drzewa procesów potrzebują działającego `ps`. Sandbox Codexa na macOS go blokuje, więc są tam pomijane (`SKIP_WITHOUT_PS`). Przed PR uruchom `npm run check` poza sandboxem.
- Atrapa SDK (`stubSdk`) i nagrania toolchainu (`fakeRun`) zastępują SDK w `npm test`. Nagrania syntetyczne powstają tylko w katalogu testu, nigdy w `test/fixtures/toolchain/recordings/`.
- Lista aktywnych plików planu ma być równa liście, którą kompiluje SDK. Różnica kończy się błędem, nigdy cichym pominięciem.
- Każdy stan mutanta, kompletność, score i kod wyjścia wynikają z `src/run/results.ts`. Nie licz ich w innym miejscu.
- `report --run` odtwarza `report.json` bajt w bajt, więc model raportu nie zawiera ścieżek bezwzględnych ani czasu generacji.
- Sesja symulatora ma własny port i katalogi. Nie dotykaj symulatorów, których przebieg nie uruchomił.

## Gdzie szukać szczegółów

Przed zmianą modułu przeczytaj właściwą sekcję i zaktualizuj ją razem z kodem.

| Obszar | Dokument |
| --- | --- |
| Pliki Jungle, dowiązania, planer (`src/jungle-adapter.ts`, `src/plan.ts`, `src/mutation/`) | [architecture](docs/architecture.md), sekcje o planie i aktywnych plikach |
| Próby, symulator, atrapa (`src/toolchain/`, `src/run/`, `test/helpers/fake-run.ts`) | [architecture](docs/architecture.md), „Wykonanie prób i atrapa toolchainu” |
| Kontrola plików przed baseline | [source-check](docs/source-check.md) |
| Stany, score, kody wyjścia, raporty | [architecture](docs/architecture.md), [report](docs/report.md) |
| Projekt walidacyjny i limity czasu | [validation](docs/validation.md) |
| Słownik | [GLOSSARY.md](GLOSSARY.md) |
