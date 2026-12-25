using Toybox.Lang;

// Żadne wystąpienie tekstów operatorów poniżej nie jest kodem: komentarze, napis i deklaracje typów
// nie mogą stać się miejscem mutacji.
module Decoys {
    // a < b && c >= d, true and false, 1 + 2 - 3 * 4 / 5 % 6, x == y, z != w
    /* (a <= b) == (c != d) or (e > f) */

    function text(value as Lang.Number, flag as Lang.Boolean) as Lang.String {
        var note = "napis: a < b, c >= d, e && f, g and h, true, false, 1 + 2 - 3 * 4 / 5 % 6, x == y, z != w";
        note = note.substring(0, value);
        return note;
    }

    function typed(value as Lang.Number, flag as Lang.Boolean) as Lang.Boolean {
        var copy = value;
        return flag;
    }
}
