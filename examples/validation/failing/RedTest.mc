using Toybox.Lang;
using Toybox.Test;

// Przypadek 5 zestawu kontrolnego C1: ten test zawsze zwraca false, więc przebieg bez mutacji nie przechodzi
// i badanie mutantów się zatrzymuje. Katalog failing nie wchodzi do monkey.jungle; test dopisuje go do sourcePath
// w kopii projektu (patrz docs/validation.md).
(:test)
function always_fails(logger as Test.Logger) as Lang.Boolean {
    return false;
}
