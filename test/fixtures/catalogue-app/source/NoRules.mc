using Toybox.Lang;

// Konstrukcje rozpoznawane przez parser, dla których katalog initial-1 nie ma reguł:
// operatory bitowe, przesunięcia, jednoargumentowe, przypisania złożone, inkrementacja,
// dekrementacja, instanceof i has. Żadna nie tworzy mutanta i żadna nie jest błędem.
module NoRules {
    function constructs(a as Lang.Number, b as Lang.Number, object as Lang.Object) as Lang.Number {
        var bitsAnd = a & b;
        var bitsOr = a | b;
        var bitsXor = a ^ b;
        var shiftedLeft = a << 2;
        var shiftedRight = a >> 1;
        var negated = -a;
        var inverted = ~b;
        var compound = a;
        compound += 1;
        compound -= 2;
        compound *= 3;
        compound /= 4;
        compound %= 5;
        compound++;
        compound--;
        var instance = object instanceof Lang.Object;
        var hasField = object has :field;
        var chosen = instance ? compound : b;
        return chosen;
    }
}
