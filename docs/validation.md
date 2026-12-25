# Walidacja na małym projekcie: zestaw kontrolny C1 i domyślne limity czasu


## Projekt walidacyjny

`examples/validation` to mała aplikacja Connect IQ z natywnymi testami `(:test)` (opis w jej katalogu). Ma trzy zakresy, z których każdy daje inny stan mutanta:

| Plik | Zakres | Mutantów | Stan |
| --- | --- | ---: | --- |
| `source/Intervals.mc` | pokryty testami: każda funkcja ma test z przypadkiem granicznym i niegranicznym | 22 | `Killed`, każdy wykryty przez `test_<funkcja>` |
| `source/History.mc` | celowo niepokryty: żaden test nie wywołuje tych funkcji | 10 | `Survived` |
| `source/Caption.mc` | sklejanie napisów plusem: zamiana na minus nie przechodzi kontroli typów | 1 | `CompileError` |

Razem 33 mutanty. To przypięty zestaw: liczba mutantów w każdej funkcji jest zapisana w tabelach `COVERED` i `UNCOVERED` w `test/sdk/validation.sdk.ts`, więc zmiana w projekcie, która dodaje albo usuwa miejsce mutacji, zatrzymuje test. Pełny przebieg bez awarii kończy się kodem 0 z kompletną oceną i mutation score 68,75% (wykryte 22 z ocenionych 32); `CompileError` jest poza score.

## Zestaw kontrolny C1

Pięć przypadków wykonuje `test/sdk/validation.sdk.ts` (`npm run test:sdk`) na prawdziwym SDK, symulatorze i `monkeydo`, każdorazowo na świeżej kopii projektu w katalogu tymczasowym.

| # | Przypadek | Jak powstaje | Stan | Kod wyjścia |
| --- | --- | --- | --- | --- |
| 1 | mutacja wykryta | mutant w `Intervals.mc`, np. `duration - elapsed` na `+` | `Killed`, wykrywa `test_remaining` | 0 |
| 2 | mutacja celowo niepokryta | mutant w `History.mc` | `Survived` | 0 |
| 3 | osobny błąd budowania | `name + state` na `-` w `Caption.mc`; kompilator kończy się kodem 105 | `CompileError` | 0 |
| 4 | osobna awaria wykonania | symulator jednej próby ginie w trakcie jej testów | `RuntimeError` | 2 |
| 5 | zatrzymanie przy nieprzechodzącym baseline | test `always_fails` dopisany do buildu | przebieg nieważny, mutanty `Pending` bez prób | 3 |

**Przypadki 1–3** zachodzą w jednym przebiegu. Dla każdego z 33 mutantów test sprawdza stan z tabeli powyżej, dokładnie jedną próbę i komplet dowodów (`compile.json`, `program.json`, `tests.json`, `parse.json` i logi). Dowodem zbudowania i wykonania właściwego, świeżego programu jest skrót PRG każdego mutanta różny od skrótu baseline. `Killed` wymaga nieudanego testu z dowodem wejścia do jego ciała (status `FAIL`, `returned-false`), a `Survived` przechodzi wszystkich 12 testów. Mutant `CompileError` nie ma programu ani dowodów testów: kompilator odrzucił go diagnostyką `Cannot perform operation 'sub' on types`.

**Przypadek 4.** Po zapisaniu planu test czeka, aż w próbie ostatniego mutanta w kolejności wykonania ruszy klient testów (`tests.stdout.log`), i wtedy ubija SIGKILL symulator tej sesji. Symulator rozpoznaje po prywatnym `TMPDIR` próby w jego środowisku, więc żaden inny symulator na maszynie nie jest dotknięty. Ostatni mutant gwarantuje, że po awarii żadna próba nie potrzebuje symulatora. Próba ma program z prawdziwego kompilatora i dowody klienta testów, a sesja symulatora skończyła się sama (`process-exit`) przed zatrzymaniem przez właściciela; status wyjścia jest nieznany (`exit status unknown`), bo symulator uruchomiony przez Launch Services nie jest procesem potomnym, a `pid` w dowodach to PID ubitej aplikacji; to rozpoznana awaria narzędzia, nie timeout. Pozostałe 32 mutantów ma stany z przebiegu bez awarii. `RuntimeError` jest poza score i nie jest wykryciem: ocena jest częściowa z jednym nierozstrzygniętym mutantem, a prowizoryczny score pomija cel awarii.

**Przypadek 5.** Test dopisuje katalog `failing` do `base.sourcePath` w kopii `monkey.jungle`, tak że `always_fails` wchodzi do buildu. Przebieg bez mutacji wykonuje prawdziwy klient testów: 12 testów projektu przechodzi, `always_fails` zwraca false. Narzędzie kończy się kodem 3 i komunikatem o przyczynie, żaden mutant nie dostaje katalogu próby, a każdy ma w `verdict.json` stan `Pending` z powodem. Score jest `N/A`.

Po każdym z trzech przebiegów test sprawdza, że nie został żaden proces SDK; w przypadku 4 także, że port sesji nie nasłuchuje.

## Pomiar czasu pełnego przebiegu

### Metoda

`npm run measure:validation -- [--repeats N]` (`scripts/measure-validation.ts`, domyślnie trzy powtórzenia) wykonuje N pełnych przebiegów `mutamonkey run` bez flag limitów czasu, każdy na świeżej kopii projektu walidacyjnego w osobnym procesie CLI. Czas przebiegu to czas procesu CLI od uruchomienia do zakończenia, czyli do gotowego raportu; to zakres z C1, łącznie z budowaniem, testami bez mutacji i próbami mutantów. Etapy liczy `test/helpers/run-timing.ts` z dowodów w katalogu przebiegu:

| Etap | Źródło w katalogu przebiegu | Ogranicza go |
| --- | --- | --- |
| budowanie | `compile.json`: czas procesu `monkeyc` | `--timeout-build` |
| start symulatora | `tests.json`: czas od uruchomienia symulatora do nasłuchu na porcie | `--timeout-start` |
| testy | `tests.json`: czas procesu `monkeydo` | `--timeout-test` |
| zatrzymanie symulatora | `tests.json`: od końca klienta testów do zamknięcia sesji symulatora | brak limitu |

Pomiar odrzuca powtórzenie, które zakończyło się kodem innym niż 0, ma ocenę niekompletną albo zostawiło proces SDK, i kończy się kodem 1, gdy któryś przebieg przekroczył 10 minut. Wolny test `validation.sdk.ts` drukuje ten sam podział dla swojego pełnego przebiegu, a limitem czasu tego testu jest cel 10 minut.

### Wynik pomiaru

Pełne wyjście `npm run measure:validation` z 25 listopada 2026 r., 14:43–14:52 UTC. `darwin 25.6.0` to jądro macOS 26.6.2.

```text
Pomiar czasu przebiegu: examples/validation
Warunki: darwin 25.6.0 arm64, 10 CPU (Apple M1 Pro), Node v24.14.1, SDK 9.2.0, mutamonkey 0.0.0, 2026-11-25T14:43:22.172Z.

Czas przebiegu to czas procesu `mutamonkey run` od uruchomienia do gotowego raportu. Etapy liczone są z dowodów w katalogach
przebiegów: budowanie to czas procesu `monkeyc`, start symulatora to czas od uruchomienia symulatora do nasłuchu na porcie,
testy to czas procesu `monkeydo`, zatrzymanie symulatora to czas od końca klienta testów do zamknięcia sesji symulatora.
„Poza próbami” to reszta czasu procesu (start CLI, odczyt projektu, obraz wejścia, plan, zapisy dowodów i raportów).
W komórce etapu: suma czasu etapu i najdłuższa pojedyncza próba. Obciążenie to średnia liczba procesów z ostatniej
minuty, przed powtórzeniem i po nim.

| Powtórzenie | Czas przebiegu | Próby | budowanie (monkeyc) | start symulatora | testy (monkeydo) | zatrzymanie symulatora | Poza próbami | Obciążenie |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 159.1 s | 34 | 71.1 s (maks. 3.41 s) | 5.3 s (maks. 0.21 s) | 81.0 s (maks. 2.59 s) | 1.0 s (maks. 0.10 s) | 0.6 s | 13.4 → 12.1 |
| 2 | 159.9 s | 34 | 71.7 s (maks. 4.06 s) | 5.4 s (maks. 0.27 s) | 81.1 s (maks. 2.70 s) | 1.1 s (maks. 0.13 s) | 0.6 s | 12.1 → 8.4 |
| 3 | 156.2 s | 34 | 68.4 s (maks. 2.53 s) | 5.3 s (maks. 0.21 s) | 80.8 s (maks. 2.66 s) | 1.0 s (maks. 0.04 s) | 0.6 s | 8.4 → 5.9 |

Powtórzenie 1, pierwsza próba (baseline/attempts/0001, zimny start): budowanie 2.18 s, start symulatora 0.21 s, testy 2.47 s.
Powtórzenie 2, pierwsza próba (baseline/attempts/0001, zimny start): budowanie 2.21 s, start symulatora 0.21 s, testy 2.46 s.
Powtórzenie 3, pierwsza próba (baseline/attempts/0001, zimny start): budowanie 2.53 s, start symulatora 0.16 s, testy 2.43 s.

Etap we wszystkich powtórzeniach (102 prób). „Dłużej niż 3× mediana” liczy próby, w których etap trwał więcej niż
trzy mediana tego etapu: to próby rozciągnięte przez obciążenie maszyny, które podnoszą średnią i maksimum.
  budowanie (monkeyc)        mediana   1.96 s, średnia   2.07 s, maksimum   4.06 s, dłużej niż 3× mediana: 0 z 102
  start symulatora           mediana   0.16 s, średnia   0.16 s, maksimum   0.27 s, dłużej niż 3× mediana: 0 z 99
  testy (monkeydo)           mediana   2.45 s, średnia   2.45 s, maksimum   2.70 s, dłużej niż 3× mediana: 0 z 99
  zatrzymanie symulatora     mediana   0.03 s, średnia   0.03 s, maksimum   0.13 s, dłużej niż 3× mediana: 3 z 99

Średni udział w czasie przebiegu: budowanie (monkeyc) 44.4%, start symulatora 3.4%, testy (monkeydo) 51.1%, zatrzymanie symulatora 0.7%, poza próbami 0.4%.
Na jedną próbę przypada średnio 4.66 s (łączny czas przebiegów podzielony przez 102 prób).
W 10 minutach mieści się około 128 prób przy tym czasie próby.
Czas przebiegu: najkrótszy 156.2 s, mediana 159.1 s, najdłuższy 159.9 s.
Cel C1, pełny przebieg najwyżej 10 minut: spełniony.
Obserwowane maksima etapów z 102 prób: budowanie 4.06 s, start symulatora 0.27 s, testy 2.70 s.
```

Trzy powtórzenia trwały 156–160 s, czyli około 2,7 minuty. Cel 10 minut jest spełniony z co najmniej 3,7-krotnym zapasem.

**Serie sprawdzeniowe.** Godzinę wcześniej, między 14:08 a 14:31 UTC, wykonano pięć pełnych przebiegów tego samego projektu na kodzie gałęzi bazowej (ten sam przebieg przez toolchain, limity czasu miały jeszcze stare wartości domyślne), każdorazowo osobnym procesem `mutamonkey run`. Rozbicie na etapy policzono tym samym wzorem co `test/helpers/run-timing.ts`, ale skryptem jednorazowym, którego nie ma w repozytorium, więc te wiersze nie są do powtórzenia poleceniem. Maszyna była wtedy silniej obciążona innymi procesami.

| Przebieg | Godzina UTC | Obciążenie z minuty przed i po | Czas | Budowanie: maks. | Start symulatora: maks. | Testy: maks. | Zatrzymanie: maks. |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 14:08 | 19,8 po przebiegu | 238,4 s | 22,2 s | 0,26 s | 10,1 s | 7,1 s |
| 2 | 14:15 | 15,2 → 14,5 | 192,6 s | 16,8 s | 0,21 s | 5,8 s | 7,0 s |
| 3 | 14:18 | 14,5 → 22,8 | 194,8 s | 20,1 s | 6,2 s | 11,6 s | 0,05 s |
| 4 | 14:22 | 22,8 → 10,1 | 171,5 s | 14,7 s | 0,26 s | 2,6 s | 0,06 s |
| 5, pierwszy przebieg wolnego testu | 14:28 | 5,4 → 7,9 | 170,2 s | 14,5 s | 0,22 s | 2,5 s | 0,04 s |

### Co ogranicza czas

1. **Liczba prób razy stały koszt próby.** Próby idą po kolei, bo każda dostaje świeżą sesję symulatora. W typowej próbie (mediana) kompilator trwa 1,96 s, start symulatora 0,16 s, klient testów 2,45 s, a zatrzymanie symulatora 0,03 s. Dwa starty JVM, kompilator i klient testów, to 95,5% czasu przebiegu. Pełny przebieg projektu walidacyjnego to 34 próby po około 4,66 s. Pierwsza próba (zimny start) nie odbiega od pozostałych: budowanie 2,18–2,53 s.
3. **Obciążenie maszyny.** W pomiarze własnym, przy średnim obciążeniu 6–13, żadna próba budowania, startu symulatora ani testów nie przekroczyła trzech median swojego etapu. W czterech seriach sprawdzeniowych przy obciążeniu 10–25 w każdym przebiegu pojedyncze próby budowania trwały 15–22 s, a w jednym start symulatora trwał 6,2 s i klient testów 11,6 s. Najdłuższy przebieg serii (238,4 s) trwał o połowę dłużej niż mediana pomiaru (159,1 s), mimo że była to ta sama liczba prób. Pod obciążeniem czas przebiegu ogranicza maszyna, nie narzędzie. Pojedyncze powolne próby zdarzają się też przy mniejszym obciążeniu: w przebiegu 5, przy obciążeniu 5–8, jedno budowanie trwało 14,5 s.
2. **Rozmiar zestawu testów nie ma znaczenia, dopóki testy są krótkie.** Klient testów wykonuje tu 12 testów w medianie 2,45 s. W badaniu B4 ten sam klient wykonywał 2 testy w 2,46–2,61 s. Czas klienta to więc głównie jego start i inicjalizacja programu, a nie liczba testów.
4. **Sporadyczne powolne zamknięcie sesji symulatora.** Zatrzymanie symulatora to zwykle 0,03 s. W pomiarze 3 sesje z 99 zamykały się dłużej niż trzy mediany (do 0,13 s), a w seriach sprawdzeniowych dwie sesje zamykały się około 7 s.

Przy 4,66 s na próbę w 10 minutach mieści się około 128 prób. Przy średnim czasie próby z najdłuższego przebiegu serii (7,0 s) jest to około 86 prób. Pomiar narzędzia mieści się więc w widełkach szacunku z B4 (80–100 przebiegów w 10 minut, liczone z małego fixture i innego instrumentu), a bez obciążenia wykracza poza ich górną granicę.

## Domyślne limity czasu

Domyślne limity czasu to budowanie 90 s, start symulatora 30 s i testy 50 s.

Zasada: domyślny limit fazy to co najmniej cztery razy najdłuższa zaobserwowana próba tej fazy, zaokrąglona w górę do pełnych 10 s. Najdłuższą próbę bierzemy ze wszystkich obserwacji łącznie, pomiaru własnego i serii sprawdzeniowych (272 próby), bo maksimum zależy od obciążenia maszyny w czasie pomiaru, a limit ma chronić próbę także na obciążonej maszynie.

| Faza | Mediana próby (pomiar) | Najdłuższa próba w pomiarze | Najdłuższa obserwacja łącznie | Limit | Limit ÷ najdłuższą obserwację | Limit ÷ mediana |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| budowanie | 1,96 s | 4,06 s | 22,2 s | 90 s | 4,0× | 46× |
| start symulatora | 0,16 s | 0,27 s | 6,2 s | 30 s | 4,8× | 188× |
| testy | 2,45 s | 2,70 s | 11,6 s | 50 s | 4,3× | 20× |

Dlaczego margines cztery:

- Najdłuższa obserwacja to maksimum z 272 prób, nie górna granica. Pod większym obciążeniem niż w czasie pomiaru próba może trwać dłużej.
- Budowanie i testy trwają dłużej w większych projektach. Projekt walidacyjny jest mały, a w jego typowej próbie kompilator i klient testów to niemal sam koszt startu. Margines zostawia miejsce na projekty wielokrotnie większe.
- Limit za krótki zafałszowuje wynik: deadline kompilacji daje `Inconclusive`, deadline startu symulatora `RuntimeError`, a deadline testów uruchamia ponowienie i kontrolny baseline, które kończą się `Inconclusive`, gdy ponowienie przechodzi. Limit za długi wydłuża tylko oczekiwanie na faktycznie zawieszony proces.

Start symulatora nie zależy od projektu, więc jego margines nad medianą jest najwięksi. To celowe: pojedynczy start pod obciążeniem trwał 6,2 s, a poprzedni domyślny limit z B3 (15 s) dawałby na to tylko 2,4-krotny zapas. Limity budowania i testów w B3 wynosiły po 90 s; limit testów jest teraz krótszy (50 s), bo wynika z pomiaru, a nie z limitu badania.

Projekt z długą kompilacją albo długim zestawem testów, jak również mocno obciążona maszyna, wymaga własnych wartości: sekcji `timeouts` w `mutamonkey.config.json` albo flag `--timeout-build`, `--timeout-start` i `--timeout-test`. Nowy pomiar daje `npm run measure:validation`, także dla własnego projektu przez `--project <katalog>`. `test/timeouts.test.ts` przypina wartości w zachowaniu `run`, w helpie i w tym dokumencie.

## Granice

- Pomiary pochodzą z jednego komputera (Apple M1 Pro, 10 rdzeni, macOS 26.6.2), SDK 9.2.0, profilu `venu441mm` i Node v24.14.1. Na innym sprzęcie i przy innym SDK czasy mogą być inne.
- Obciążenie maszyny nie było sterowane. Pomiar własny wykonano przy średnim obciążeniu 6–13, cztery serie sprawdzeniowe przy 10–25, a piątą przy 5–8; we wszystkich przypadkach to inne procesy użytkownika. Serii sprawdzeniowych nie da się powtórzyć poleceniem.
- Najdłuższa zaobserwowana próba z 272 prób nie wyklucza dłuższych pojedynczych prób, zwłaszcza pod większym obciążeniem niż w czasie obserwacji.
- Czasy faz liczone są z zegara procesu CLI i zegarów procesów SDK na jednej maszynie, z dokładnością do milisekund. Są miarą czasu trwania, nie zużycia procesora.
