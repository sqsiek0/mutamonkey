# Pomijanie sprawdzeń `null`

Włącz flagę `--remove-null-guards` w `plan`, `preview` lub `run`, aby dodać operator `NullGuardRemoval` z grupy `garmin`. Możesz połączyć tę flagę z `--has-to-false`.

Każdy mutant zastępuje jedno porównanie w warunku `if` lub `else if`. Porównanie ma dokładnie jeden operand będący literałem `null`. Operator przyjmuje wynik, jaki porównanie dałoby dla wartości różnej od `null`, niezależnie od kolejności operandów.

| Warunek | Warunek po mutacji |
| --- | --- |
| `if (value == null)` | `if (false)` |
| `if (!(null == (value)))` | `if (!(false))` |
| `if (value != null && ready())` | `if (true && ready())` |
| `if (ready() or null != value)` | `if (ready() or true)` |

Operator szuka porównań w warunku oraz pod `!`, `&&`, `||`, `and` i `or`. Zastępuje całe porównanie wraz z nawiasami operandów, więc pomija też obliczenie sprawdzanej wartości. Pozostałe części wyrażenia zachowują kolejność i reguły krótkiego spięcia. Na przykład w `true && ready()` wywołanie `ready()` może zajść także wtedy, gdy sprawdzana wartość była `null`.

Operator pomija porównania w argumentach wywołań wewnątrz warunku, w pętlach, w operatorze trójargumentowym i poza warunkami `if`. Pomija też porównania zawierające komentarz oraz deklaracje wyłączone z mutacji, w tym `(:test)`.

## Sprawdzenie na Connect IQ SDK

Te polecenia wymagają macOS z aktywnym Connect IQ SDK i profilem `venu441mm`.

```sh
npm run build
node --test test/sdk/null-guard.sdk.ts
```

Test dodaje [GuardResult.mc](../test/fixtures/null-guard/GuardResult.mc) i jego test natywny do kopii projektu `catalogue-covered`. Dla mutanta `value == null` → `false` oczekuje świeżego PRG, potwierdzonego wysłania programu do symulatora i stanu `Killed` po wyniku `FAIL` testu `distinguishesNull`. Status `SKIP` oznacza brak wymaganego środowiska.

Poniższe polecenia zapisują dowody kompilacji z kopii projektu. Ustaw `SDK` na ścieżkę instalacji SDK, a `KEY` na ścieżkę klucza deweloperskiego DER.

```sh
project=$(mktemp -d)
cp -R test/fixtures/catalogue-covered/. "$project/"
cp test/fixtures/null-guard/GuardResult.mc "$project/source/"
cp test/fixtures/null-guard/GuardResultTest.mc "$project/tests/"
node dist/cli.js preview --project "$project" --sdk "$SDK" --key "$KEY" \
  --scope source/GuardResult.mc --remove-null-guards --json
```

`plan.json` w katalogu podanym przez `preview` zawiera zamianę domyślną `==` → `!=` i zamianę opcjonalną `value == null` → `false`. Wynik `sha256: null` oznacza odrzucenie mutanta przez kompilator. Pole `evidence` wskazuje katalog z `compile.json` i logami kompilacji. Jeśli zmiana sprawdzenia `null` naruszy reguły zawężania typów w projekcie, `run` zapisze odrzuconego mutanta jako `CompileError`. Testy uruchamiają się dopiero po uzyskaniu świeżego PRG.
