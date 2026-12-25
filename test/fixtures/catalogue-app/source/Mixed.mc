using Toybox.Lang;
using Toybox.Test;

// Plik mieszany: kod aplikacji obok deklaracji (:test). Mutowane są tylko miejsca poza deklaracjami
// testowymi, czyli >= w appSide i + w helper; <, >, or i false w deklaracjach testowych są wyłączone.
module Mixed {
    function appSide(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b;
    }
}

class MixedCases {
    function helper(a as Lang.Number) as Lang.Number {
        return a + 1;
    }

    (:test)
    function methodCase(logger as Test.Logger) as Lang.Boolean {
        return 2 > 1 or false;
    }
}

(:test)
function mixedAtBoundary(logger as Test.Logger) as Lang.Boolean {
    logger.debug("1 < 2 and true");
    return 1 < 2;
}
