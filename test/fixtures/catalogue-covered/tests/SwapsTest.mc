using Toybox.Lang;
using Toybox.Test;

// Po jednym teście na pokryte miejsce ze Swaps.mc. Każdy zwraca false po zamianie któregokolwiek operatora w tym miejscu.
(:test)
function swap_below(logger as Test.Logger) as Lang.Boolean {
    return Swaps.below(1, 2) && !Swaps.below(2, 2);
}

(:test)
function swap_atMost(logger as Test.Logger) as Lang.Boolean {
    return Swaps.atMost(2, 2) && !Swaps.atMost(3, 2);
}

(:test)
function swap_above(logger as Test.Logger) as Lang.Boolean {
    return Swaps.above(2, 1) && !Swaps.above(2, 2);
}

(:test)
function swap_atLeast(logger as Test.Logger) as Lang.Boolean {
    return Swaps.atLeast(2, 2) && !Swaps.atLeast(1, 2);
}

(:test)
function swap_same(logger as Test.Logger) as Lang.Boolean {
    return Swaps.same(2, 2) && !Swaps.same(2, 3);
}

(:test)
function swap_different(logger as Test.Logger) as Lang.Boolean {
    return Swaps.different(2, 3) && !Swaps.different(2, 2);
}

(:test)
function swap_both(logger as Test.Logger) as Lang.Boolean {
    return Swaps.both(true, true) && !Swaps.both(true, false);
}

(:test)
function swap_either(logger as Test.Logger) as Lang.Boolean {
    return Swaps.either(true, false) && !Swaps.either(false, false);
}

(:test)
function swap_keywordBoth(logger as Test.Logger) as Lang.Boolean {
    return Swaps.keywordBoth(true, true) && !Swaps.keywordBoth(false, true);
}

(:test)
function swap_keywordEither(logger as Test.Logger) as Lang.Boolean {
    return Swaps.keywordEither(false, true) && !Swaps.keywordEither(false, false);
}

(:test)
function swap_add(logger as Test.Logger) as Lang.Boolean {
    return Swaps.add(2, 3) == 5;
}

(:test)
function swap_subtract(logger as Test.Logger) as Lang.Boolean {
    return Swaps.subtract(5, 3) == 2;
}

(:test)
function swap_multiply(logger as Test.Logger) as Lang.Boolean {
    return Swaps.multiply(6, 3) == 18;
}

(:test)
function swap_divide(logger as Test.Logger) as Lang.Boolean {
    return Swaps.divide(7, 2) == 3;
}

(:test)
function swap_remainder(logger as Test.Logger) as Lang.Boolean {
    return Swaps.remainder(7, 2) == 1;
}

(:test)
function swap_label(logger as Test.Logger) as Lang.Boolean {
    // Napisy porównujemy przez equals: == porównuje obiekty, nie treść.
    return Swaps.label("Tab", "let").equals("Tablet");
}

(:test)
function swap_yes(logger as Test.Logger) as Lang.Boolean {
    return Swaps.yes();
}

(:test)
function swap_no(logger as Test.Logger) as Lang.Boolean {
    return !Swaps.no();
}
