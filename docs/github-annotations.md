# Adnotacje o mutantach w GitHub Actions

Wywołaj [workflow](../.github/workflows/mutant-annotations.yml) z procesu `pull_request`, który ma już raport dla commitu `github.event.pull_request.head.sha`. Workflow korzysta z [kontekstu job na GitHub.com](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context). GitHub Enterprise Server nie udostępnia wymaganych pól `job.workflow_repository` i `job.workflow_sha`. Workflow wymaga tylko `contents: read`. Używa Node.js i Gita. Nie uruchamia SDK, nie dodaje komentarzy i nie ustala progu wyniku.

## Przekaż raport z tego samego przebiegu

W zadaniu `mutations` pobierz kod z `ref: ${{ github.event.pull_request.head.sha }}`. Domyślny checkout PR może wskazywać próbny merge. W katalogu przebiegu zapisz SHA **w momencie tworzenia raportu**. Zachowaj ten plik razem z raportem, jeśli przenosisz go między maszynami.

```bash
git rev-parse HEAD > "$RUN_DIR/head.sha"
```

Po przygotowaniu raportu skopiuj zwykłe pliki do pustego katalogu i wyślij go jako artefakt. Użyj runnera z `rsync`. Opcja `--no-links` pomija dowiązania, także do korzenia projektu. Pliki docelowe leżą już pod ścieżkami z manifestu. Ustaw `RUN_DIR` w środowisku zadania na katalog konkretnego przebiegu. Artefakt zawiera kod projektu oraz zasoby. Udostępniaj go tylko tam, gdzie odbiorcy mogą je czytać.

```yaml
- name: Stage mutation report
  shell: bash
  run: |
    stage=$(mktemp -d)
    cp "$RUN_DIR/head.sha" "$RUN_DIR/report.json" "$stage/"
    rsync -r --no-links "$RUN_DIR/input/" "$stage/input/"
    echo "MUTATION_ARTIFACT=$stage" >> "$GITHUB_ENV"
- uses: actions/upload-artifact@v7
  with:
    name: mutamonkey-${{ github.event.pull_request.head.sha }}
    path: ${{ env.MUTATION_ARTIFACT }}
    include-hidden-files: true
    if-no-files-found: error
    retention-days: 1
```

Dodaj poniższe zadanie pod `jobs`. W innym repozytorium zastąp `<SHA>` pełnym SHA wersji mutamonkey z tym workflow. Dla prywatnego repozytorium mutamonkey zezwól w ustawieniach Actions na wywołanie workflow przez repozytorium projektu. Checkout narzędzia wymaga wtedy osobnego sekretu `MUTAMONKEY_READ_TOKEN` z prawem odczytu zawartości wyłącznie repozytorium mutamonkey. Używaj go tylko w zaufanych przebiegach. PR z forka bez dostępu do sekretu nie pobierze prywatnego narzędzia.

W samym mutamonkey użyj `uses: ./.github/workflows/mutant-annotations.yml` i pomiń `secrets`.

```yaml
annotations:
  needs: mutations
  permissions:
    contents: read
  uses: sqsiek0/mutamonkey/.github/workflows/mutant-annotations.yml@<SHA>
  secrets:
    tool-read-token: ${{ secrets.MUTAMONKEY_READ_TOKEN }}
  with:
    project-prefix: apps/watch
```

Pomiń `with`, jeśli projekt leży w korzeniu repozytorium. Dla podkatalogu podaj ścieżkę od korzenia z separatorem `/`, bez końcowego ukośnika i bez segmentów `.` lub `..`. Jeden przebieg obsługuje jeden raport. Zadanie wywołujące określa, jak powstaje raport. Repozytorium mutamonkey nie generuje go automatycznie dla każdego PR.

## Odczytaj wynik

Dla każdego mutanta w stanie `Survived` na dodanej linii GitHub pokazuje zmianę operatora i pierwsze 12 znaków ID. Pełne ID pozostaje w `report.json` i w wyniku `--format json`. GitHub może ograniczyć liczbę wyświetlanych adnotacji. Przykład z testu CLI dla linii 5 w pliku `source/GoalBoundary.mc` wygląda tak.

```text
::warning file=source/GoalBoundary.mc,line=5::Tests didn't detect >= → >%0AMutant: daf01e5fb970
```

Jeśli wyrażenie zajmuje kilka linii, `annotate` dodaje adnotację, gdy diff dodaje pierwszą linię wyrażenia. Pole `lineText` zawiera tę linię. Narzędzie porównuje całe `change.before` z obrazem wejścia, także linie spoza fragmentu pokazanego w diffie.

Pełny wynik można odtworzyć lokalnie w repozytorium projektu po rozpakowaniu artefaktu do `report/`.

```bash
git diff --full-index "$BASE_SHA...$HEAD_SHA" -- > changes.diff
mutamonkey annotate --report report/report.json --diff changes.diff --format github --project-prefix apps/watch
```

Brak trafień daje komunikat `No surviving mutants on changed lines.` Brak artefaktu, niezgodność wersji, binarny diff źródła `.mc`, nierozstrzygnięty mutant na zmienionej linii lub błąd narzędzia daje informację o niedostępnym wyniku. Zadanie ma `continue-on-error: true`. Nie zmienia zasad dla zadania `mutations`.

W razie błędu sprawdź log kroku `Annotate the pull request`. Workflow porównuje pliki wymienione w `files` i `buildSupport` manifestu z obiektami Git w commicie PR. Pliki generowane poza Gitem, zmiany końców linii i zasoby pobrane przez Git LFS mogą uniemożliwić potwierdzenie zgodności. Producent raportu odpowiada za kompletność obrazu i prawdziwość wyniku testów.
