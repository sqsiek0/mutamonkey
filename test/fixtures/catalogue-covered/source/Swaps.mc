using Toybox.Lang;

// Po jednym miejscu na każdy oryginał katalogu initial-1, każdy pokryty własnym testem z przypadkiem
// granicznym i niegranicznym, oraz cztery miejsca bez testów. Testy budują z kontrolą typów strict.
module Swaps {
    // Porównania: dwa przypadki wykrywają obie alternatywy tego samego operatora.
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

    // Operatory logiczne.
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

    // Arytmetyka. Sklejanie napisów plusem: zamiana na minus nie przechodzi kontroli typów (operator - nie jest
    // zdefiniowany dla napisów), więc kompilator odrzuca program.
    function add(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a + b;
    }
    function subtract(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a - b;
    }
    function multiply(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a * b;
    }
    function divide(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a / b;
    }
    function remainder(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a % b;
    }
    function label(prefix as Lang.String, name as Lang.String) as Lang.String {
        return prefix + name;
    }

    // Literały Boolean.
    function yes() as Lang.Boolean {
        return true;
    }
    function no() as Lang.Boolean {
        return false;
    }

    // Miejsca bez testów: ich mutanty przechodzą wszystkie testy.
    function spareAtLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b;
    }
    function spareAdd(a as Lang.Number, b as Lang.Number) as Lang.Number {
        return a + b;
    }
    function spareEither(a as Lang.Boolean, b as Lang.Boolean) as Lang.Boolean {
        return a || b;
    }
    function spareNo() as Lang.Boolean {
        return false;
    }
}
