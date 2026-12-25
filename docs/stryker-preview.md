# Lokalny eksport stanów Strykera i badge

W katalogu repozytorium uruchom skrypt na Node.js 24.14.1 lub nowszym. Podaj zapisany [`report.json`](report.md) z mutamonkey i istniejący katalog nadrzędny na podglądy.

```sh
preview=$(node scripts/stryker-export.ts /path/to/run/report.json /path/to/previews)
```

Po udanym zakończeniu polecenia otwórz `"$preview/mutation-score.svg"` w przeglądarce. Plik `"$preview/stryker-states.json"` zawiera identyfikatory mutantów i mapowanie stanów. Zawiera też kompletność przebiegu i score mutamonkey. Oba pliki powstają z tego samego raportu. Kolejne wywołanie tworzy nowy katalog, a zawartość obu plików dla tego samego wejścia jest identyczna.

| Wynik w raporcie | Tekst na badge |
| --- | --- |
| Kompletny, z wyliczalnym score | Procent z raportu, wyświetlony z dokładnością mutamonkey |
| Kompletny, z zerowym mianownikiem score | `N/A` |
| Częściowy | `Incomplete` |
| Nieważny | `Invalid` |

W częściowym wyniku JSON oznacza ewentualny procent jako `binding: false`. `Inconclusive` i `NotRun(limit)` trafiają z oryginalnym stanem do `omitted`, ponieważ Stryker nie ma odpowiadających im stanów. Dla nieważnego przebiegu listy `mapped` i `omitted` są puste. Jeżeli wejście jest uszkodzone lub ocena nie zgadza się ze stanami mutantów, skrypt kończy się kodem 1 i nie wskazuje nowego katalogu. Używaj ścieżki z bieżącego udanego wywołania.

## Opcjonalna publikacja

Skrypt zapisuje pliki lokalnie i działa bez połączenia z siecią. Eksport jest mapowaniem stanów dla przyszłej integracji. Dashboard Strykera potrzebuje osobnego adaptera do swojego formatu, który może wymagać pełnych tekstów plików, ścieżek i treści zmian. Nie przesyłaj raportu wejściowego ani katalogu przebiegu. Mogą zawierać kod, nazwy testów i dane diagnostyczne.

Jeśli właściciel zdecyduje o publikacji, najpierw ustal odbiorców i sprawdź zawartość pliku przeznaczonego do udostępnienia. Sam SVG ujawnia wynik lub stan przebiegu, a JSON także identyfikatory i stany poszczególnych mutantów. Publikacja w zewnętrznym Dashboardzie i konfiguracja jego poświadczeń wymagają osobnej decyzji właściciela.
