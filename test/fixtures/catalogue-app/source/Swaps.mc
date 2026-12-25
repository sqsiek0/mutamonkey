using Toybox.Lang;

// Dokładnie jedno miejsce na każdy oryginał z katalogu initial-1, bez literałów Boolean
// poza dwiema funkcjami yes/no. 17 miejsc daje 25 mutantów: osiem oryginałów ma dwie alternatywy.
module Swaps {
    function below(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a < b;
    }
    function atMost(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a <= b;
    }
    function above(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a > b;
    }
    function atLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b;
    }
    function same(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a == b;
    }
    function different(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a != b;
    }
    function both(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {
        return a && b;
    }
    function either(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {
        return a || b;
    }
    function keywordBoth(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {
        return a and b;
    }
    function keywordEither(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {
        return a or b;
    }
    function add(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a + b;
    }
    function subtract(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a - b;
    }
    function multiply(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a * b;
    }
    function divide(a as Lang.Number, b as Lang.Number) as Lang.Float {
        return a / b;
    }
    function remainder(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a % b;
    }
    function yes() as Lang.Boolean {
        return true;
    }
    function no() as Lang.Boolean {
        return false;
    }
}
