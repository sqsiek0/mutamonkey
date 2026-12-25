# Kontrakt `report.json` dla konsumenta

Ten dokument opisuje pola `report.json`, na których program albo agent czytający raport może polegać przy `reportSchemaVersion: 1`. Dla każdego mutanta odpowiada na cztery pytania: jaki kod zmieniono, jaki był wynik, który test wykrył zmianę i gdzie leżą zapisane dowody. `test/report-contract.test.ts` przypina te pola na przebiegach atrapy toolchainu. Atrapa nie tworzy trzech rzadkich przypadków wyboru `transcript`: ostatniej próby z niepustym stderr i stdout budowania naraz, ostatniej próby z samym stdout budowania i ostatniej próby bez żadnego z trzech logów. Te przypadki opisuje tylko ten dokument.

`report.json` leży w katalogu przebiegu (`<out>/<znacznik-UTC>-<losowy>/`), gdy `--report` obejmuje format `json`, co jest domyślne. `mutamonkey report --run <katalog>` odtwarza go z samego katalogu przebiegu, bez projektu i SDK. Odczyt raportu nie wykonuje mutanta ponownie. Pokazuje wynik zapisany przez `run`.

## Ścieżki

Ścieżki w raporcie nie zaczynają się od `/` i nie zawierają segmentu `..`. Mają trzy różne podstawy.

| Podstawa | Pola |
| --- | --- |
| Katalog przebiegu | `mutants[].dir`, `transcript`, `attempts[].dir`, `attempts[].logs.*`, `files.*`, `timeoutCheck.controlBaseline`, `baseline.attempt`, `baseline.logs.*`, `controlBaselines[].attempt`, `controlBaselines[].triggeredBy.mutant`, `interrupt.attempt` |
| Katalog mutanta (`dir`) | `attempts[].retryOf.attempt`, `timeoutCheck.triggeredBy`, `timeoutCheck.retry`, `controlBaselines[].triggeredBy.attempt` |
| Projekt | `mutants[].file`, `files[].path`, `survived[].file`. Kopia pliku sprzed zmiany leży w katalogu przebiegu pod `input/<ścieżka>`. |

W nienaruszonym katalogu przebiegu zapisanym przez `run` każda z tych ścieżek różna od `null` wskazuje istniejący plik albo katalog. Odnośniki do logów (`attempts[].logs`, `baseline.logs` i `transcript` mutanta innego niż `Killed`) raport wylicza przy każdym odczycie z plików na dysku. Odnośnik do logu pojawia się tylko wtedy, gdy log istnieje i ma treść. Pozostałe ścieżki, w tym `transcript` mutanta `Killed`, pochodzą z zapisanych plików JSON i raport nie sprawdza ich przy odczycie. Po ręcznym usunięciu pliku taki odnośnik zostaje.

Po próbie `run` usuwa `workspace/` i `build/` (chyba że podano `--keep-workspaces`), więc raport nie odsyła do tych katalogów.

## Pola mutanta

Każdy element `mutants[]` ma pola z tabeli. Ścieżki w tabeli są względne wobec katalogu przebiegu, chyba że opis mówi inaczej.

| Pole | Znaczenie |
| --- | --- |
| `id` | Identyfikator mutanta. |
| `dir` | Katalog mutanta, np. `mutants/3f84c4da37dc`. Próby mutanta i jego zapisy leżą pod nim. Kontrolny baseline z procedury timeoutu leży poza nim, w `timeoutCheck.controlBaseline`. |
| `file` | Ścieżka zmienionego pliku w projekcie. Kopia sprzed zmiany leży pod `input/<file>`. |
| `location` | `line` i `column` miejsca zmiany, liczone od 1. Kolumna jest w jednostkach UTF-16 (`columnUnit`). |
| `original`, `replacement` | Tekst przed zmianą i po niej. |
| `change` | `line` wskazuje pierwszą zmienioną linię. `before` i `after` zawierają pełne linie przed zmianą i po niej, połączone znakiem LF. `contextBefore` i `contextAfter` obejmują najwyżej dwie linie po każdej stronie całego zmienionego fragmentu. `null`, gdy plik w obrazie wejścia nie zgadza się z zapisanym mutantem. |
| `state` | Wynik mutanta: jeden z `Killed`, `Survived`, `Timeout`, `CompileError`, `RuntimeError`, `Inconclusive`, `Pending`, `NotRun(limit)`, `Ignored`. |
| `reason` | Opis wyniku dla człowieka. Jego treść nie jest częścią kontraktu. |
| `detectedBy` | Nazwy testów, którym końcowy wynik `Killed` przypisuje wykrycie zmiany. Niepuste tylko przy `Killed`. |
| `failedTests` | Wszystkie testy ze statusem `FAIL` albo `ERROR` (nazwa, status, komunikaty) z próby, która dała `Killed`. Przy innych stanach puste. |
| `transcript` | Główny dowód wyniku. Opis niżej. |
| `attempts[]` | Próby mutanta w kolejności wykonania: katalog próby (`dir`), ponowienie (`retryOf`), wynik procesów budowania i testów oraz odnośniki do logów (`logs`). |
| `files.mutant` | `mutant.json`, czyli zapis mutanta z planu. |
| `files.verdict` | `verdict.json`, czyli jedyny zapis wyniku mutanta. `null`, gdy pliku brakuje przy odczycie. |

## Odpowiedzi na cztery pytania

Miejsce i treść zmiany opisują `file`, `location`, `original` i `replacement`. Pełne linie znajdziesz w `change.before` i `change.after`.

Jaki był wynik: `state`. Liczniki, kompletność i mutation score całego przebiegu są w `outcome`.

Gdy brakuje `verdict.json`, wybrany mutant ma stan `Pending`. Pozostałe mutanty zachowują `Ignored` lub `NotRun(limit)` z planu. Jeśli liczniki różnią się od zapisanych w `run.json`, raport przelicza ocenę z dostępnych stanów i pomija porównanie z progiem. Wynik procentowy jest wtedy niewiążący. Przy zerowym mianowniku i dla nieważnego przebiegu raport pokazuje `N/A`. Pole `outcome.exitCode` zachowuje kod wyjścia pierwotnego przebiegu.

Po utracie werdyktu przebieg z kodem 0 lub 1 może mieć w odtworzonym raporcie `outcome.completeness` równe `partial`. Polecenie `annotate` sprawdza wtedy, czy każdy nierozstrzygnięty mutant był wybrany, ma stan `Pending` i `files.verdict` równe `null`. Sprawdza też zgodność liczników i oceny ze stanami mutantów. Brak werdyktu poza dodanymi liniami nie blokuje adnotacji. Nierozstrzygnięty mutant na dodanej linii nadal kończy `annotate` kodem 4.

Który test wykrył zmianę: `detectedBy`. Test trafia tam tylko z dowodem wejścia do ciała testu, czyli ze statusem `FAIL` albo z ramką funkcji testu na stosie wyjątku. Każda nazwa z `detectedBy` jest w `failedTests`, a każda nazwa z `failedTests` jest w `baseline.expectedTests`. `failedTests` może zawierać testy spoza `detectedBy`, gdy test zakończył się błędem bez dowodu wejścia do ciała.

Gdzie są dowody: `transcript`, `attempts[].logs`, `files.mutant` i `files.verdict`. Przy `Killed` `transcript` to stdout klienta testów z próby, która rozstrzygnęła wynik. Przy innych stanach to pierwszy niepusty log ostatniej próby w kolejności: stdout testów, stderr budowania, stdout budowania. `transcript` jest `null`, gdy mutant nie miał prób albo ostatnia próba nie zostawiła żadnego z tych logów.

## Czego raport nie mówi

Puste `detectedBy` nie oznacza braku pokrycia. Znaczy tylko, że końcowy wynik nie jest `Killed`. Raport nie mierzy pokrycia, więc nie wiadomo z niego, czy jakikolwiek test wykonał zmienioną linię. Puste `detectedBy` nie wyklucza też, że test padł w jednej z prób. Na przykład po timeoutzie ponowienie może dać `FAIL`, a wynik końcowy to wtedy `Inconclusive`. Takie szczegóły są tylko w `parse.json` i `tests.stdout.log` prób.

`Timeout` liczy się do wykrytych mutantów, ale nie ma testu wykrywającego, więc `detectedBy` jest puste. Dowody timeoutu są w `timeoutCheck` i w `tests.json` prób.

`Timeout` wymaga, żeby w obu próbach mutanta, w pierwszej i w ponowieniu, ruszył jakiś test, czyli żeby stdout testów miał linię `Executing test`. Gdy w którejkolwiek z nich klient testów doszedł do limitu bez takiej linii, wynik to `Inconclusive`, także przy przechodzącym kontrolnym baseline'ie. Taki przebieg ma ocenę częściową i kod wyjścia 2, a próg nie jest sprawdzany. Gdy kontrolny baseline nie przechodzi, przebieg jest nieważny (kod 3), tak jak przy każdym timeoucie. Pusty stdout pokazuje tylko, że klient nie skończył w limicie, a nie że program mutanta zaczął testy. `timeoutCheck` i logi obu prób zostają. `transcript` wskazuje ostatnią próbę: jej stdout testów, a gdy jest pusty, log budowania.

`RuntimeError` dostaje mutant, którego programu `shell` z SDK nie wysłał do symulatora. Narzędzie zapisuje każde wywołanie `shell push` w `tests.push.log` próby, a odczyt trafia do `tests.json` jako `push`: `pushed`, `failed` z komunikatem `shell` albo `unknown`, gdy logu nie ma. `shell` z SDK 9.2.0 kończy się kodem 0 także wtedy, gdy nie otworzył pliku, więc wysłanie liczy się tylko z linią `File pushed successfully`. Taki mutant ma jedną próbę, bez ponowienia i bez kontrolnego baseline'u, bo ta sama ścieżka zawiedzie tak samo. Dotyczy to wysłania nieudanego w pierwszej próbie. Gdy pierwsza próba doszła do limitu, a wysłanie zawiodło dopiero w ponowieniu, procedura timeoutu biegnie dalej i wynik to `Inconclusive` (ponowienie nie ma linii `Executing test`). Baseline z nieudanym wysłaniem unieważnia przebieg (kod 3). W każdej próbie, także baseline'u i ponowienia, narzędzie nie czeka na limit klienta testów: gdy w logu stoi domknięty wpis nieudanego wysłania programu, zatrzymuje sam klient, więc `tests.json` takiej próby ma `termination: "aborted"`, a symulator kończy się zwykłym `owner-stop`. Raport nie linkuje `tests.push.log`, a schemat `report.json` się nie zmienia.

Linia `Executing test` też nie dowodzi, że zawiesił się kod mutanta. Narzędzie nie odróżnia pętli w teście od zawieszenia SDK po starcie testu, więc taki przypadek nadal daje `Timeout`. `report --run` odtwarza wynik zapisany w `verdict.json` i nie klasyfikuje mutantów od nowa, więc przebiegi zapisane przed tą zasadą zachowują swój `Timeout`.

`Survived` znaczy, że w ostatniej próbie przeszły wszystkie testy z `baseline.expectedTests`. Inny zestaw testów daje `Inconclusive`, nie `Survived`. Raport nie wylicza testów osobno dla każdego mutanta.

Raport nie podaje, która próba rozstrzygnęła wynik. To pole (`decidedBy`) jest tylko w `verdict.json`.

## Przykłady

Oba przykłady pochodzą z przebiegu na atrapie toolchainu SDK (`completeRun` w `test/helpers/study-runs.ts`), a nie z prawdziwego SDK. Projekt testowy ma plik `source/GoalBoundary.mc` i dwa testy, `b2_first` i `b2_second`. Wpisy są skrócone: bez `id`, `operators`, `groups`, `selected` i linii kontekstu w `change`.

### Killed

```json
{
  "dir": "mutants/3f84c4da37dc",
  "file": "source/GoalBoundary.mc",
  "location": { "line": 17, "column": 22, "columnUnit": "utf-16" },
  "original": ">=",
  "replacement": ">",
  "change": { "line": 17, "before": "        return value >= 4;", "after": "        return value > 4;" },
  "state": "Killed",
  "reason": "tests detected the change: b2_first FAIL",
  "detectedBy": ["b2_first"],
  "failedTests": [{ "name": "b2_first", "status": "FAIL", "messages": ["DEBUG (19:50): B2_PAYLOAD=RETURN-FALSE;TEST=first"] }],
  "transcript": "mutants/3f84c4da37dc/attempts/0001/tests.stdout.log",
  "interruptedBy": null,
  "timeoutCheck": null,
  "attempts": [
    {
      "dir": "mutants/3f84c4da37dc/attempts/0001",
      "retryOf": null,
      "durationMs": 0,
      "compile": { "termination": "process-exit", "exitCode": 0 },
      "tests": { "kind": "ran", "termination": "process-exit", "exitCode": 1 },
      "logs": {
        "compileStdout": "mutants/3f84c4da37dc/attempts/0001/compile.stdout.log",
        "compileStderr": null,
        "testsStdout": "mutants/3f84c4da37dc/attempts/0001/tests.stdout.log",
        "testsStderr": null,
        "simulatorStdout": null,
        "simulatorStderr": "mutants/3f84c4da37dc/attempts/0001/simulator.stderr.log"
      }
    }
  ],
  "files": { "mutant": "mutants/3f84c4da37dc/mutant.json", "verdict": "mutants/3f84c4da37dc/verdict.json" }
}
```

Z tego wpisu konsument odczyta, że w linii 17 `>=` zamieniono na `>` i test `b2_first` to wykrył. Przebieg testów z tej próby jest w `transcript`.

### Survived

```json
{
  "dir": "mutants/49895529ec09",
  "file": "source/GoalBoundary.mc",
  "location": { "line": 5, "column": 22, "columnUnit": "utf-16" },
  "original": ">=",
  "replacement": ">",
  "change": { "line": 5, "before": "        return value >= 0;", "after": "        return value > 0;" },
  "state": "Survived",
  "reason": "all expected tests pass (2)",
  "detectedBy": [],
  "failedTests": [],
  "transcript": "mutants/49895529ec09/attempts/0001/tests.stdout.log",
  "interruptedBy": null,
  "timeoutCheck": null,
  "attempts": [
    {
      "dir": "mutants/49895529ec09/attempts/0001",
      "retryOf": null,
      "durationMs": 0,
      "compile": { "termination": "process-exit", "exitCode": 0 },
      "tests": { "kind": "ran", "termination": "process-exit", "exitCode": 1 },
      "logs": {
        "compileStdout": "mutants/49895529ec09/attempts/0001/compile.stdout.log",
        "compileStderr": null,
        "testsStdout": "mutants/49895529ec09/attempts/0001/tests.stdout.log",
        "testsStderr": null,
        "simulatorStdout": null,
        "simulatorStderr": "mutants/49895529ec09/attempts/0001/simulator.stderr.log"
      }
    }
  ],
  "files": { "mutant": "mutants/49895529ec09/mutant.json", "verdict": "mutants/49895529ec09/verdict.json" }
}
```

Z tego wpisu konsument odczyta, że w linii 5 `>=` zamieniono na `>`, a oba testy z `baseline.expectedTests` przeszły. Nie odczyta, czy którykolwiek z nich wykonał linię 5.

### Odpowiedniki w `examples/validation`

Na prawdziwym SDK odpowiednikiem przykładu `Killed` jest mutant funkcji `remaining` w `source/Intervals.mc`: linia 8, `-` → `+`, czyli `return duration - elapsed;` → `return duration + elapsed;`. Oczekiwany wynik to `Killed` z `detectedBy: ["test_remaining"]`. Odpowiednikiem przykładu `Survived` jest mutant funkcji `isImproving` w `source/History.mc`: linia 16, `>` → `<=`. Żaden test nie wywołuje tej funkcji, więc oczekiwany wynik to `Survived` z pustym `detectedBy`. Wyniki w tym akapicie są oczekiwane według [README projektu](../examples/validation/README.md), a nie przepisane z wygenerowanego raportu.

Zobacz też [adnotacje o mutantach w GitHub Actions](github-annotations.md).
