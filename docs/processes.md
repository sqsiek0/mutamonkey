# Zatrzymywanie procesów SDK

Opis dotyczy procesów uruchamianych przez [startProcess](../src/toolchain/process.ts).
Na macOS symulatorem uruchamianym przez Launch Services zarządza osobno
[hidden-simulator.ts](../src/toolchain/hidden-simulator.ts).

## Kolejność zdarzeń

1. Pierwsze `stop()` robi migawkę `ps` przed wysłaniem sygnałów. Zapisuje członków
   grupy i ich potomków. Wysyła jeden SIGTERM do grupy. Osobny SIGTERM po PID dostają
   tylko potomkowie spoza grupy.
2. Jeśli przez 750 ms od wysłania SIGTERM nie nastąpiło `close`, granica ponownie
   czyta `ps`. Wysyła SIGKILL do grupy oraz do procesów wskazanych przez
   `killTargets`. Funkcja uwzględnia bieżące drzewo, żywe PID-y z wcześniejszej
   migawki i ich potomków. Przy błędzie `ps` eskalacja używa numeru grupy
   i zapisanych wcześniej PID-ów. [Wybór celów SIGKILL](../src/toolchain/tree.ts)
3. Gdy lider już zakończył pracę i nastąpiła eskalacja, granica czeka do 1000 ms
   na zamknięcie potoków. Ustawia `pipesSevered` tylko po odcięciu otwartego potoku.
4. Przy `close` granica sprząta pozostałe procesy także po naturalnym wyjściu lidera.
   Jeśli `close` nastąpi wcześniej, sprzątanie może wysłać SIGKILL przed upływem
   750 ms. Końcowe sprzątanie robi do dziesięciu rund. Każda może zeskanować `ps`,
   ponowić SIGKILL i zakończyć pętlę po zniknięciu wykrytych procesów. Gdy sprawdzenie
   nie znajduje grupy i wcześniejsza migawka jest pusta, sprzątanie pomija `ps`.
   Po zakończeniu `done` kolejne `stop()` pomija skan i sygnały.

Lider może zakończyć pracę przed zamknięciem potoków. Jeśli `stop()` nadejdzie po
zdarzeniu `exit`, granica sprząta procesy i zachowuje `termination: "process-exit"`.

Testy sprawdzają naturalne EOF
i ponowne `stop()` po `done`. Testy granicy procesów sprawdzają też dokładnie jeden
SIGTERM, eskalację do SIGKILL i odcięcie potoku trzymanego przez niewidocznego potomka.

## Koszt końcowego sprzątania

Uruchom `node scripts/measure-process-sweep.ts` z Node.js 24. Skrypt mierzy
prawdziwy synchroniczny skan `ps` i wybór celów na migawce z jednym sztucznym
procesem obecnym we wszystkich dziesięciu rundach. Wariant 50 ms korzysta z tych
samych czasów i sprawdza próg przed rozpoczęciem kolejnej rundy. Skan i wybór
celów są mierzone, a model pomija koszt sygnałów. Cztery powłoki uruchamiają
krótkie procesy `sleep` po jednym na powłokę, maksymalnie 200 na powłokę.
Skrypt zatrzymuje rotację po zakończeniu pomiaru i czeka na wszystkie powłoki.
Osobny pomiar obejmuje prawdziwe zakończenie przez `runProcess`. W tej próbie
lider kończy pracę od razu, a potomek wymagający sprzątania ma własny limit 1 s.

Próbka z Linuksa 6.8 i Node.js 24.14.1 na VPS-ie z sześcioma CPU i obciążeniem
8,12 w ostatniej minucie przed startem. Siedem prób na wariant, z naprzemienną
kolejnością. Czasy w ms podano jako medianę i zakres. W próbach z rotacją skany
widziały od 17 do 25 różnych PID-ów obciążenia na próbę i od 188 do 199 żywych
procesów w tablicy. Wszystkie skany i próby zakończenia przeszły kontrole skryptu.

| Pomiar | Bez rotacji | Z rotacją |
| --- | ---: | ---: |
| Jeden skan `ps` z parsowaniem | 46,72 (22,65–528,93) | 54,70 (21,70–415,06) |
| Dziesięć skanów z wyborem celów | 531,79 (318,16–1758,11) | 752,01 (573,41–1078,10) |
| Te same skany przy progu 50 ms | 97,10 (52,18–343,90) | 102,68 (73,79–275,54) |

Przy rzeczywistym `runProcess` od startu do wyniku upłynęło 64,89 ms
(16,35–147,67) dla pustej grupy i 206,88 ms (98,56–835,33) z potomkiem do usunięcia.
Druga seria siedmiu prób z rotacją dała 713,52 ms (467,23–1083,97) za dziesięć
rund. Próg 50 ms dał 96,26 ms (67,81–450,90) i znów pozwolił na jedną lub dwie
rundy.
Skany stanowiły większość czasu w modelu dziesięciu rund. Zakresy obu wariantów
nachodzą na siebie, więc pomiar nie izoluje wpływu rotacji od obciążenia VPS-a.
Dotyczy prostych procesów na Linuksie. Koszt w przebiegu SDK i na macOS pozostaje
niezmierzony.

Zachowujemy dziesięć rund. Próg 50 ms wycinał od ośmiu do
dziewięciu rund, także bez rotacji. W próbach pod obciążeniem wybrany próg był
bliski medianie pojedynczego skanu. Próg ogranicza liczbę ponowień, a synchroniczne
`ps` może samodzielnie przekroczyć zadany czas. Wycięte rundy odbierają szansę
na wykrycie potomka utworzonego w trakcie SIGKILL. Wrócimy do limitu czasu, jeśli
koszt ujawni się w przebiegach SDK. Wtedy trzeba będzie zmierzyć również koszt
pojedynczego skanu i skuteczność sprzątania po jego przerwaniu.

## Granice identyfikacji procesów

W dwóch kontrolowanych próbach lider utworzył nowego potomka w osobnej sesji
dopiero w obsłudze SIGTERM. Kiedy lider żył do eskalacji, drugi skan odnalazł
potomka po PPID i SIGKILL go zakończył. Kiedy lider zakończył pracę przed
eskalacją, potomek stracił powiązanie przed końcowym skanem. Po `done` wciąż
odpowiedział na plik testowy i zakończył się sam. W tej próbie
`leftoverKilled` miało wartość `false`. To odtwarza ograniczenie z założenia 13.
[Testy granicy procesów](../test/toolchain-process.test.ts)

Dla założenia 17 skrypt podstawia syntetyczną tablicę. Po zniknięciu pierwotnych
procesów obcy proces z tym samym PGID trafia do drzewa grupy. Gdy grupa jest pusta,
obcy proces z PID-em znanym z wcześniejszej migawki trafia na listę celów SIGKILL.
Próba nie wysyła sygnałów dla tych danych. Sam numer identyfikuje proces lub
grupę w chwili skanu albo sygnału 0. System może przydzielić ten numer ponownie
przed następnym sygnałem. Ryzyko obejmuje `stop()` między `exit` a `close` oraz
sprzątanie przy `close`. [Skrypt pomiarowy](../scripts/measure-process-sweep.ts)

Oba ograniczenia zostają otwarte. Dodatkowy skan zmniejszyłby
okno na ucieczkę, a sprawdzenie sygnałem 0 pozostawiłoby okno ponownego użycia
numeru. Do zamknięcia tych przypadków potrzeba mechanizmu, który utrzymuje
tożsamość lub przynależność procesów między skanami. Wracamy do tematu przy
pozostałych procesach SDK, zmianie zachowania SDK podczas zamykania albo
sygnale dostarczonym poza przebieg.
