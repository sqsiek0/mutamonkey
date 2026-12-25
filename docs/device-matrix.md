# Uruchom macierz urządzeń

Z katalogu głównego repozytorium wykonaj `npm ci`. Użyj wersji Node.js wymaganej przez [package.json](../package.json). Polecenia macierzy budują CLI przed uruchomieniem.

## Sprawdź potok na atrapie

```sh
npm run demo:device-matrix -- --devices fenix7,venu441mm
```

Po zakończeniu zobaczysz dwa wiersze z wynikami.

```text
fenix7: 1/2 (50.00%)
venu441mm: 1/1 (100.00%)
```

`Fixture replay (recorded toolchain)` oznacza, że zbudowane CLI wykonuje przebiegi na kopii fixture'a i odtwarza nagrania toolchainu. Wyniki są deterministyczne. Do powtórki wystarczą pliki z repozytorium. Oba profile pochodzą z atrapy SDK.

## Uruchom na lokalnym Connect IQ SDK

- Zainstaluj Connect IQ SDK i profile wszystkich urządzeń z listy przez SDK Manager. Użyj maszyny z działającym kompilatorem, symulatorem i środowiskiem Java wymaganym przez SDK. Korzystaj z materiałów Garmin zgodnie z umową deweloperską. Przechowuj SDK, symulator, definicje urządzeń i czcionki w lokalnej instalacji. [Instrukcja Garmin](https://developer.garmin.com/connect-iq/connect-iq-basics/getting-started/) · [Connect IQ Developer Agreement](https://developer.garmin.com/connect-iq/sdk/)
- Wskaż lokalny plik klucza deweloperskiego w formacie DER (PKCS#8). Trzymaj klucz poza projektem, repozytorium i katalogiem artefaktów. Polecenie przekazuje CLI ścieżkę do klucza.
- Użyj projektu z natywnymi testami `(:test)` i manifestem obsługującym wszystkie wskazane profile. Próbę rozpocznij na małym projekcie. Czas przebiegów sumuje się, a obrazy wejścia, raporty i logi każdego urządzenia zajmują osobne miejsce na dysku.

```sh
npm run device-matrix -- --devices fenix7,venu441mm \
  --project "$PROJECT" --sdk "$SDK" --key "$KEY" --out "$MATRIX_OUT"
```

`--devices` przyjmuje jedną listę unikalnych identyfikatorów oddzielonych przecinkami. Dozwolone znaki to małe litery ASCII, cyfry, `_` i `-`. Identyfikator zaczyna się literą lub cyfrą. Skrypt uruchamia po jednym `mutamonkey run` w podanej kolejności, z tym samym projektem i osobnym `--device`. W trybie lokalnym uruchamia toolchain SDK niezależnie od zmiennej środowiskowej używanej do odtwarzania nagrań.

## Odczytaj wynik i dowody

Skrypt wypisuje ścieżkę nowego katalogu `mutamonkey-device-matrix-*`. Użyj `--out`, by zmienić jego katalog nadrzędny. Domyślnie jest to katalog tymczasowy systemu. W trybie SDK wybierz miejsce poza całym katalogiem `--project`. Skrypt rozwiązuje dowiązania w obu ścieżkach, także gdy docelowy katalog jeszcze nie istnieje. Jeśli katalog wyjściowy pokrywa się z projektem albo leży wewnątrz niego, skrypt kończy się kodem `2` przed zapisem artefaktów. Dzięki temu następne urządzenie nie zobaczy kopii źródeł z poprzedniego przebiegu.

- `summary.txt` zawiera wiersz dla każdego urządzenia. Procent dotyczy wykrytych mutantów wśród ocenionych na tym urządzeniu.
- `matrix.json` zapisuje tryb, wiersze z wynikami, kody wyjścia i sygnały procesów CLI oraz względną ścieżkę każdego znalezionego raportu.
- `devices/<id>/stdout.log` i `stderr.log` zachowują wyjście procesu. `devices/<id>/runs/<run-id>/` zawiera jego raport i dowody. Każde wywołanie macierzy tworzy nowy katalog, więc ponowienie odczytuje raporty wyłącznie z bieżącego wywołania.

Artefakty obejmują kopie źródeł i lokalne ścieżki zapisane w logach.

| Wiersz | Znaczenie |
| --- | --- |
| `detected/evaluated (%)` | Kompletna ocena z dodatnim mianownikiem. |
| `N/A` | Kompletna ocena bez mutantów w mianowniku. |
| `invalid run` | CLI unieważniło przebieg, na przykład po błędzie baseline'u. |
| `incomplete report` | Raport opisuje część przebiegu lub zapisane pola nie zgadzają się z werdyktami. |
| `missing report` | W katalogu urządzenia brakuje jednoznacznego, zwykłego pliku `report.json`. |

Macierz używa tego samego agregatora co `node scripts/device-scores.ts DEVICE=REPORT.json ...`. Agregator sprawdza wersję i urządzenie w raporcie oraz zgodność wyniku z werdyktami. Każdy wiersz zachowuje własny mianownik. Macierz nie wylicza średniej procentów. [Kontrakt report.json](report.md)

Kod macierzy to `0`, gdy każde CLI kończy się powodzeniem i każdy wiersz ma procent albo `N/A`. Kod `1` oznacza błąd wykonania lub nieużyteczny raport. Skrypt próbuje kolejnych urządzeń po błędzie pojedynczego CLI. Kod `2` oznacza błędne argumenty skryptu. Po `SIGINT` lub `SIGTERM` skrypt zatrzymuje bieżący przebieg, pomija kolejne urządzenia i zwraca `130`.
