# Podgląd identycznych programów

`preview` pokazuje, które zmiany dają dokładnie ten sam plik PRG co oryginał lub wcześniejszy mutant. Każde takie dopasowanie to jedno potencjalnie zbędne uruchomienie całego zestawu testów. Sam podgląd uruchamia tylko kompilator. Zwykłe `run` nadal testuje każdy zbudowany mutant i liczy wynik po staremu.

Z katalogu głównego repozytorium po `npm ci && npm run build` (wymaga Node.js `>=24.14.1`) można sprawdzić [projekt walidacyjny](../examples/validation/README.md).

```sh
node dist/cli.js preview --project examples/validation --sdk "$SDK" --key "$KEY"
```

`SDK` wskazuje katalog instalacji Connect IQ, a `KEY` plik klucza dewelopera. Działają te same ustawienia projektu, urządzenia, testów, wykluczeń, flag kompilatora, klucza i limitu czasu budowania co w `run`. Opcje `--scope` i `--limit` zawężają wybór. Porównanie obejmuje tylko wybrane mutanty w tym jednym wywołaniu.

## Jak odczytać wynik

W terminalu widać identyfikator, plik, pozycję i zmianę każdego dopasowanego lub odrzuconego mutanta. `identical PRG to baseline` oznacza zgodność z oryginałem. Jeśli po `to` występuje identyfikator, wskazuje pierwszy mutant z tym samym programem.

- Trzy mutanty identyczne z oryginałem dają trzy potencjalne oszczędności.
- Trzy mutanty identyczne ze sobą, ale różne od oryginału, dają dwie. Pierwszy program nadal wymaga testów.
- Mutant odrzucony przez kompilator nie daje oszczędności. Nie ma programu do przetestowania.

Licznik zakłada jedno uruchomienie zestawu na zbudowany mutant. Nie obejmuje powtórek po przekroczeniu czasu ani kosztu kompilacji. Identyczność plików dotyczy konkretnego środowiska budowania. Nie dowodzi równoważności źródeł ani powtarzalności testów.

## Skąd pewność, że porównujemy właściwe pliki

SDK 9.2.0 zapisał w PRG pełne ścieżki źródeł i plików wygenerowanych przez kompilator. W eksperymencie na `venu441mm` sama zmiana nazwy katalogu z A na B wpłynęła na osiem bajtów ścieżek i 1022 bajty podpisów. Porównywanie plików z oddzielnych katalogów zwykłego `run` przeoczyłoby takie dopasowania.

Podgląd zapisuje kopię wejścia i plan. Dla każdej kompilacji odtwarza źródła z tej kopii i zaczyna z pustym katalogiem wyjściowym. W obrębie jednej serii ścieżki są stałe. Najpierw buduje oryginał, następnie każdy wybrany mutant z jedną zmianą, na końcu ponownie oryginał. Dla N mutantów daje to N + 2 kompilacje.

Porównanie uwzględnia wyłącznie świeżo zbudowane, niepuste pliki. Skrót SHA-256 pomaga znaleźć kandydatów. Każde dopasowanie wymaga porównania wszystkich bajtów, łącznie z podpisami. Podczas pracy potrzeba miejsca na jedną kopię każdego różnego PRG. Po zakończeniu znikają kopie robocze i programy.

## Pliki i błędy

W katalogu pod `--out` pozostają `input/`, `plan.json` i dowody kompilacji w `compiles/<baseline|skrót ID|repeat>/`. Zawierają polecenie kompilatora, skrót zmienionego źródła, informacje o programie i logi. Ścieżki robocze w poleceniu dotyczą momentu kompilacji.

Po udanym porównaniu powstaje `preview.json`. Opcja `--json` wypisuje ten sam dokument. Wersja 1 zawiera `baselineSha256`, `potentialTestRunsSaved` i listę `comparisons`. Każdy wpis podaje pełne `id`, względny katalog `evidence`, `sha256` lub null dla odrzuconej kompilacji oraz `identicalTo` (baseline, pełne ID wcześniejszego mutanta albo null przy braku dopasowania). Po `id` można znaleźć zmianę w `plan.json`.

Kod 0 oznacza ukończone porównanie. Jeśli brakuje wiarygodnego wyniku kompilacji mutanta (kod 2), oryginału nie udało się zbudować lub jego kopie się różnią (kod 3), podgląd nie podaje szacunku. Przerwanie sygnałem podczas kompilacji daje kod 130.

## Sprawdzenie na SDK 9.2.0

Dla projektu walidacyjnego z `-t -l 3 -O 0` na `venu441mm` powstały 32 różne programy mutantów, każdy inny od oryginału. Kompilator odrzucił zmianę w Caption.mc. Oszczędność wyniosła zero.

Osobny [test na kopii projektu](../test/sdk/preview.sdk.ts) przy `-O 3` sprawdza dwa przypadki. Zmiana `0 + 0` na `0 - 0` daje identyczny program, a `n - 1` na `n + 1` zmienia go. Podgląd wskazuje jedną potencjalną oszczędność. Sam ten test można uruchomić bez symulatora po zbudowaniu CLI.

```sh
node --test test/sdk/preview.sdk.ts
```

## Opcjonalna mutacja sprawdzania dostępności API

Flaga `--has-to-false` w `plan`, `preview` i `run` dodaje operator `HasToFalse` z grupy `garmin` do 21 domyślnych reguł. Każdy mutant zastępuje jedno całe wyrażenie `obiekt has :symbol` wartością `false`. W efekcie program pomija też obliczenie obiektu po lewej stronie. Na przykład `!(obj has :method)` staje się `!(false)`.

Mutacja obejmuje nawiasy operandów i zachowuje nawiasy wokół całego warunku. Na przykład `!((obj) has (:method))` daje `!(false)`. Wyrażenie może zajmować kilka linii. Poza zakresem zmiany plik zachowuje oryginalne bajty, w tym BOM i końce linii CRLF.

Jeśli `false` stykałoby się z sąsiednim słowem, plan uwzględnia w `replacement` spację po odpowiedniej stronie. Na przykład `return(obj) has (:method)and ok;` daje `return false and ok;`.

W terminalu `preview`, postęp `run`, lista `Tests to add` i tekstowe adnotacje pokazują całe wyrażenie w jednym wierszu. Pole `original` w JSON zachowuje podział na linie.

Na Macu z ustawionymi `SDK` i `KEY` uruchom w katalogu repozytorium po zbudowaniu CLI:

```sh
project=$(mktemp -d)
cp -R test/fixtures/catalogue-covered/. "$project/"
cp test/fixtures/has-to-false/Capabilities.mc "$project/source/"
node dist/cli.js preview --project "$project" --sdk "$SDK" --key "$KEY" \
  --scope source/Capabilities.mc --has-to-false --json
```

Plan obejmuje dwie zamiany wyrażenia `has` i jedną zamianę `&&` na `||`. Sprawdź wynik kompilacji każdego mutanta w raporcie podglądu.
