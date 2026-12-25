# Testowanie mutacyjne Monkey C

Pojęcia opisujące badanie, czy testy wykrywają celowo wprowadzone zmiany programu.

## Language

**Mutant**:
Wersja programu z celowo wprowadzoną zmianą, używana do sprawdzenia skuteczności istniejących testów.

**Operator mutacji**:
Reguła określająca rodzaj celowej zmiany programu, z której powstaje mutant.

**Katalog mutacji**:
Zestaw operatorów mutacji dostępnych w danej wersji narzędzia. Pierwszy zestaw nie zamyka możliwości dodawania kolejnych operatorów.

**Zakres mutowania**:
Zbiór miejsc we własnym kodzie aplikacji, które podlegają mutowaniu dla wybranej konfiguracji urządzenia i wyboru plików. Nie obejmuje testów, kodu generowanego ani zewnętrznych zależności.

**Plan mutacji**:
Opis wybranych plików, znalezionych mutantów i zastosowanych wykluczeń dla zakresu mutowania. Powstaje przed próbami wykonania mutantów.

**Duplikat mutanta**:
Powtórne zgłoszenie tej samej edycji tego samego źródła, z identycznym miejscem, oryginałem i zamianą. Różne zamiany w tym samym miejscu są osobnymi mutantami.

**Wyciszenie mutanta**:
Jawna decyzja o wyłączeniu mutanta z prób i mutation score, z zapisanym powodem. Nie oznacza wykrycia mutacji przez testy.

**Mutant równoważny**:
Mutant, którego zmiana nie wpływa na obserwowalne zachowanie programu w zadanym zakresie i konfiguracji. Samo przejście testów nie dowodzi równoważności.

**Przebieg bez mutacji (baseline)**:
Badanie niezmienionego programu, które stanowi punkt odniesienia dla badania mutantów.

**Kontrolny baseline**:
Ponowny przebieg bez mutacji wykonany po podejrzanym timeoucie mutanta. Sprawdza, czy program oryginalny wciąż przechodzi w tym samym środowisku. Jego niepowodzenie unieważnia przebieg.

**Próba wykonania mutanta**:
Pojedyncza próba zbudowania i przetestowania konkretnego mutanta. Ponowienie jest kolejną próbą tego samego mutanta.

**Wynik mutanta**:
Jedna klasyfikacja mutanta na podstawie dowodów ze wszystkich jego prób. Liczba prób nie zwiększa liczby mutantów w podsumowaniu.

**Mutant wykryty przez testy**:
Mutant, dla którego pełny i wiarygodny wynik testów potwierdza niepowodzenie rzeczywiście wykonanego testu. Niepowodzeniem może być także nieudana asercja lub wyjątek podczas wykonywania zmienionego kodu.

**Wykryta mutacja (detected)**:
Mutacja wykryta przez niepowodzenie testu albo przez wiarygodnie przypisany jej timeout. Jest to zbiorcza kategoria wyniku.

**Timeout przypisany mutantowi**:
Przekroczenie limitu wykonania, które można wiarygodnie powiązać ze zmianą wprowadzoną przez mutanta. Ten wynik jest odrębny od niepowodzenia testu oraz problemu wykonania o nieustalonej przyczynie.

**Mutant niewykryty przez testy**:
Mutant, dla którego pełny i wiarygodny wynik potwierdza przejście wszystkich oczekiwanych testów. Ten wynik nie dowodzi nieszkodliwości zmiany.

**Nierozstrzygnięty wynik mutanta**:
Wynik, dla którego brak wystarczających dowodów do wiarygodnej klasyfikacji mutanta. Wynik ten pozostaje odrębny od stwierdzonego błędu kompilacji i timeoutu wiarygodnie przypisanego mutantowi.

**Test wykrywający mutanta**:
Rzeczywiście wykonany test, którego niepowodzenie dało wykrycie mutanta. Wymaga dowodu wejścia do ciała testu: wyniku FAIL albo ramki funkcji testu na stosie wyjątku. Sama nazwa testu wypisana przed awarią nie wystarcza.

**Mutation score**:
Procent mutacji wykrytych przez testy lub potwierdzony timeout wśród mutantów z wiarygodnie ocenionym zachowaniem testów. Nie obejmuje niekompilowalnych wariantów, problemów wykonania ani nierozstrzygniętych wyników.

**Ocena częściowa**:
Ocena, w której część mutantów pozostaje niewykonana, nierozstrzygnięta lub niemożliwa do oceny z powodu problemów narzędzi. Jej mutation score opisuje tylko oceniony podzbiór.

**Przerwanie przebiegu**:
Zatrzymanie przebiegu sygnałem SIGINT lub SIGTERM. Bieżąca próba jest przerywana razem z drzewem procesów, a jej dowody zostają. Mutant bez końcowego wyniku, także ten z przerwaną próbą, dostaje stan Pending z powodem przerwania. Przerwany baseline ani kontrolny baseline nie są nieudane, więc przerwanie nie unieważnia przebiegu. Ocena jest częściowa, a kod wyjścia to 130.

**Raport przebiegu**:
Odtwarzalny opis przebiegu zbudowany wyłącznie z jego katalogu: terminal, `report.json` i `report.html` pokazują te same dane. Polecenie `report` odtwarza go bez SDK, także po przerwaniu.

**Mutant rozstrzygnięty**:
Wybrany do prób mutant, którego stan nie czyni oceny częściową: nie jest `Pending`, `RuntimeError` ani `Inconclusive`. Mutant rozpoczęty ma co najmniej jedną próbę; niewykonany to `NotRun(limit)` albo wybrany bez żadnej próby.
