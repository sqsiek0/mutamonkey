# Kontrola listy plików przed baseline

`plan` rozwija wpisy Jungle dla wybranego urządzenia [według reguł wyboru aktywnych plików](architecture.md#wybór-aktywnych-plików). Przed baseline `run` porównuje listę planu z listą kompilatora SDK. Kontrola wykrywa także rozbieżności, których reguły planera jeszcze nie uwzględniają. Pominięcie pliku oznaczałoby, że przebieg nie utworzy w nim mutantów, choć ocena wyglądałaby na kompletną.

## Co robi `run`

Po zapisaniu planu, przed baseline, `run` kompiluje projekt użytkownika (etap `source check`). Kompiluje projekt, a nie obraz wejścia, bo obraz powstaje z planu i powtórzyłby jego pominięcie. Kompilacja ma te same flagi co próby (urządzenie, klucz, `-t`, `-l`, `-O`) i limit `--timeout-build`, a dodatkowo `--debug-log-level 1 --debug-log-output <archiwum>`. Archiwum dziennika ma plik `config.txt` z sekcją „Project Source Files”: kanoniczne ścieżki bezwzględne plików, które kompilator przyjął dla urządzenia i flag. Narzędzie zamienia każdą na ścieżkę rzeczywistą względem rzeczywistego korzenia projektu, tak jak zapisuje ścieżki planu, i porównuje ją ze wszystkimi aktywnymi plikami planu, niezależnie od roli (pliki do mutacji, testy, helpery, pliki poza `--scope` i wykluczone). Plik spoza projektu zostaje w komunikacie pod ścieżką bezwzględną. Do porównania nie wchodzą tylko pliki w katalogach przebiegów pod `--out`: gdy `--out` leży w katalogu `sourcePath`, kompilator czyta kopie z obrazów wejścia i katalogów roboczych prób tego i wcześniejszych przebiegów. Te pliki idą do osobnego pola `inOutputDirectory`. Katalog przebiegu jest rozpoznawany po tożsamości, nie po nazwie: zaraz po utworzeniu katalogu, przed kopiowaniem plików wejścia, `createRunDir` zapisuje w nim zwykły plik znacznika `.mutamonkey-run`, więc ma go nawet wcześnie przerwany przebieg. Do `inOutputDirectory` trafia wyłącznie plik nieobjęty planem w poddrzewie kopii narzędzia (`input/` albo `workspace/` próby) leżący w katalogu bezpośrednio pod `realpath(--out)`, który ma `.mutamonkey-run` jako zwykły plik (`lstat`, nie dowiązanie ani katalog) i nie zawiera samego korzenia badanego projektu. Każdy inny plik pod `--out` oraz każdy plik jawnie obecny w planie jest porównywany. Narzędzie traktuje poddrzewa `input/` i `workspace/` w swoim katalogu przebiegu jako własne artefakty, więc nie odróżnia pliku ręcznie dopisanego do cudzego `input/` albo `workspace/` od kopii utworzonej przez wcześniejszy przebieg.

### Plik użytkownika i starsze przebiegi pod `--out`

Plik `.mc` wskazany bezpośrednio w `sourcePath` może trafić do planu, a przy przeglądaniu katalogów z `sourcePath` plan pomija poddrzewo `--out` wraz z plikami użytkownika, które w nim leżą (np. `source/out/lib/Uncovered.mc` przy `--out source/out`). Kompilator ten plik buduje, więc nie powstają w nim mutanty, a ocena wyglądałaby na kompletną. Ostrzeżenie planu o `--out` w `sourcePath` mówi tylko, że kopie z obrazów wejścia mogą psuć zwykły build. Nie mówi, że plik użytkownika wypada z planu. Dlatego taki plik daje różnicę i kod 4 z jego nazwą, jak każdy inny plik pominięty przez plan. Rozwiązanie: `--out` poza `sourcePath`. `--out` nad projektem (np. `..`) nie zmienia niczego, nawet gdy katalog projektu ma nazwę o kształcie katalogu przebiegu: pliki projektu są porównywane jak zwykle.

Katalogi przebiegów ze starszych wersji narzędzia nie mają znacznika `.mutamonkey-run`, więc ich kopie pod `--out` wchodzą do porównania i mogą zakończyć przebieg kodem 4. Gdy w `missingFromPlan` jest plik pod `realpath(--out)`, komunikat błędu przypomina o tym i podaje naprawę: przenieść `--out` poza `sourcePath` albo usunąć stary katalog przebiegu.

| Wynik | Co dalej |
| --- | --- |
| listy równe (`equal`) | przebieg idzie dalej |
| listy różne (`differs`) | kod 4 przed baseline; komunikat wymienia pliki, które kompilator buduje, a plan ich nie ma, oraz pliki planu, których kompilator nie buduje; żaden mutant nie dostaje próby ani `verdict.json` |
| brak listy (`unavailable`) | przebieg idzie dalej z ostrzeżeniem na stderr i powodem w dowodach |

O wyniku decyduje obecność listy, nie kod wyjścia kompilatora. Kompilacja z błędem też ma listę i jest porównywana: przy równych listach przebieg idzie dalej, a błąd budowania zgłasza baseline (kod 3), jak dotąd. Listę daje tylko kompilacja, która zakończyła się sama z kodem wyjścia (`termination: "process-exit"`, brak sygnału i niepusty `exitCode`). Kompilacja zatrzymana po `--timeout-build`, sygnałem do przebiegu albo sygnałem wysłanym bezpośrednio do kompilatora mogła zapisać dziennik przed zatrzymaniem, więc jej lista nic nie rozstrzyga: wynik to `unavailable` z powodem wskazującym limit czasu albo sygnał, także gdy lista jest obecna albo równa planowi. Sygnał odebrany przez przebieg w trakcie kontroli, także w czasie zatrzymywania kompilacji po limicie czasu, wygrywa z jej wynikiem: przebieg kończy się kodem 130 jak przerwanie przed baseline, mutanty `Pending`, bez kodu 4 i bez ostrzeżenia o braku listy.

## Dlaczego brak listy nie blokuje przebiegu

Flagi dziennika są sprawdzone tylko na SDK 9.2.0, jedynym zainstalowanym. `monkeyc` z SDK 9.2.0 odrzuca nieznaną opcję kodem 101 („Unrecognized option”) i nie zapisuje archiwum, więc SDK bez tych flag nie zbudowałoby z nimi projektu. Nie da się pokazać, że wszystkie wspierane wersje je mają, więc brak listy nie kończy przebiegu: projekt buduje się dalej tak jak przed tą kontrolą, a użytkownik widzi ostrzeżenie z powodem. Powody, które rozróżnia narzędzie:

- `monkeyc` nie przyjmuje flag dziennika (w wyjściu „Unrecognized option”);
- `monkeyc` nie zapisał archiwum (np. bez klucza `-y` kończy się kodem 101 przed dziennikiem; baseline zgłosi wtedy ten sam błąd);
- archiwum nie ma czytelnego `config.txt` albo `config.txt` nie ma sekcji „Project Source Files”; czytnik sprawdza rozmiar i CRC-32 z katalogu centralnego archiwum, więc uszkodzone archiwum też tu trafia;
- kompilacja przekroczyła `--timeout-build` (nawet jeśli zostawiła dziennik);
- kompilator został zabity sygnałem albo zakończył się bez kodu wyjścia (nawet jeśli zostawił dziennik);
- `monkeyc` się nie uruchomił.

## Dowody w katalogu przebiegu

- `source-check.json`: `process` (argv, cwd, kod wyjścia, sygnał, `termination`, `durationMs`, ścieżki logów jak w `compile.json`), `debugLog` (`config`, `no-archive`, `no-config`), `configFile`, `plan`, `compiler` i `inOutputDirectory` (posortowane listy ścieżek; `compiler` to `null` bez listy, `inOutputDirectory` to pliki w katalogach przebiegów pod `--out`) oraz `result`.
- `source-check/stdout.log`, `source-check/stderr.log`: wyjście kompilatora.
- `source-check/config.txt`: `config.txt` z archiwum dziennika, gdy był.

PRG, `gen/`, `mir/` i archiwum dziennika powstają w katalogu tymczasowym, usuwanym po kontroli, więc `argv` w `source-check.json` wskazuje już nieistniejące pliki. Katalog przebiegu może leżeć w `sourcePath` projektu, a kompilator pisze swoje pliki obok PRG.

## Fakty z SDK 9.2.0

- Kompilacja w miejscu z `-o` poza projektem nic w projekcie nie zapisuje.
- Lista jest w `config.txt` także po błędzie składni i po błędzie typów (kod 100), z tymi samymi plikami co po udanym buildzie.
- Nieznana opcja daje kod 101 i nie zostawia archiwum.
- Kontrola kosztuje jedną kompilację projektu: 1,92–2,16 s w trzech przebiegach smoke na `examples/validation` (`durationMs` w `source-check.json`, 21 grudnia 2026 r., Apple M1 Pro). Smoke trwał 19–20 s.
- `test/sdk/sources.sdk.ts` porównuje kompilację projektu, plan i kompilację obrazu. Wpis `$(dirs)/More.mc` z `dirs = more;shared` wybiera pliki w obu katalogach.

## Atrapa toolchainu

Kontrola ma własną kolejkę `listSources` w programie atrapy, więc nie przesuwa kolejek `compile` prób. Nagranie `listSources` ma pole `sources`: ścieżki względem katalogu projektu, które atrapa zapisuje jako `config.txt` ze ścieżkami bezwzględnymi; bez tego pola kompilator nie zostawił archiwum. Pusta kolejka to kompilator bez flag dziennika (kod 101, brak archiwum), więc testy sprzed kontroli przechodzą jej ścieżką bez listy.
