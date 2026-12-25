# Projekt walidacyjny mutamonkey

Mały publiczny projekt aplikacji Connect IQ z natywnymi testami `(:test)`. Służy do dwóch celów: na jego kontrolowanych przypadkach sprawdza się stany mutamonkey (zestaw kontrolny C1), a jego pełny przebieg jest przypiętym zestawem do pomiaru czasu. Opis pomiaru i wyniki są w [docs/validation.md](../../docs/validation.md).

## Co jest w projekcie

| Plik | Rola | Stan mutantów |
| --- | --- | --- |
| `source/Intervals.mc` | Zakres pokryty testami: każda funkcja ma test z przypadkiem granicznym i niegranicznym | `Killed` (22 mutanty) |
| `source/History.mc` | Zakres celowo niepokryty: żaden test nie wywołuje tych funkcji | `Survived` (10 mutantów) |
| `source/Caption.mc` | Sklejanie napisów plusem: zamiana na minus nie przechodzi kontroli typów | `CompileError` (1 mutant) |
| `tests/` | Testy natywne `(:test)`, po jednym na funkcję z `Intervals.mc` i `Caption.mc` | nie są mutowane |
| `failing/RedTest.mc` | Test, który zawsze zwraca false; poza `monkey.jungle` | tylko przypadek 5 |

Projekt ma 33 mutanty, czyli wszystkie zamiany z katalogu `initial-1` w tych plikach. Porównanie daje dwa mutanty (na operator sąsiedni i przeciwny), więc test każdej funkcji ma przypadek graniczny i niegraniczny.

## Uruchomienie

Na świeżym checkoutcie zainstaluj zależności i zbuduj narzędzie w katalogu głównym repozytorium (wymaga Node.js `>=24.14.1` z `package.json`).

```sh
npm ci && npm run build
node dist/cli.js run --project examples/validation --sdk "$SDK" --key "$KEY"
```

Bez globalnej instalacji polecenia `mutamonkey` i `mmk` nie są w `PATH`. Z katalogu `examples/validation` użyj `node ../../dist/cli.js run --sdk "$SDK" --key "$KEY"`.

`SDK` wskazuje katalog instalacji Connect IQ, a `KEY` plik klucza dewelopera w formacie DER (PKCS#8). Urządzenie (`venu441mm`) i flagi kompilacji są w `mutamonkey.config.json`, a katalogu SDK i klucza nie ma w repozytorium. Testy i pomiar generują klucz jednorazowo na czas przebiegu.

Oczekiwany wynik bez awarii to kod wyjścia 0, ocena kompletna, `Killed 22, Survived 10, CompileError 1`, mutation score 68,75% (wykryte 22 z ocenionych 32). `CompileError` jest poza score. Sekcja `Tests to add` w podsumowaniu wskazuje wyłącznie `source/History.mc`.

## Przypadki z zestawu kontrolnego C1

| # | Przypadek | Jak powstaje | Stan | Kod wyjścia |
| --- | --- | --- | --- | --- |
| 1 | mutacja wykryta | mutant w `Intervals.mc`, np. `remaining` | `Killed` (`test_remaining`) | 0 |
| 2 | mutacja celowo niepokryta | mutant w `History.mc` | `Survived` | 0 |
| 3 | osobny błąd budowania | `+` → `-` w `Caption.mc` | `CompileError` | 0 |
| 4 | osobna awaria wykonania | zajęty port symulatora 1234 podczas jednej próby | `RuntimeError` | 2 |
| 5 | zatrzymanie przy nieprzechodzącym baseline | test `always_fails` w buildzie | przebieg nieważny, bez prób mutantów | 3 |

Przypadki 1–3 zachodzą w jednym przebiegu. Przypadek 4 wymaga, żeby w trakcie przebiegu inny proces zajął port 1234 na czas jednej próby. W przypadku 5 do `base.sourcePath` w `monkey.jungle` trzeba dopisać katalog `failing`: `base.sourcePath = source;tests;failing`. Oba warianty wykonuje wolny test `test/sdk/validation.sdk.ts` (`npm run test:sdk`) na kopii projektu.

## Porównanie bez symulatora

[Podgląd identycznych programów](../../docs/preview.md) kompiluje oryginał i wybrane mutanty, porównuje całe pliki PRG i podaje liczbę potencjalnie zbędnych uruchomień testów. Z katalogu głównego uruchom `node dist/cli.js preview --project examples/validation --sdk "$SDK" --key "$KEY"` (albo `node ../../dist/cli.js preview --sdk "$SDK" --key "$KEY"` z katalogu projektu).
