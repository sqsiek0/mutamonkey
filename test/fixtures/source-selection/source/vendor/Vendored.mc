using Toybox.Lang;

// Adnotacja boring jest w base.excludeAnnotations, więc kompilator pomija cały ten moduł.
(:boring)
module Vendored {
    function atLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b;
    }
}
