using Toybox.Lang;

// Deklaracje z adnotacją boring pomija build, bo jest w base.excludeAnnotations. Deklaracje bez niej podlegają mutowaniu.
(:boring)
class BoringClass extends Lang.Object {
    function compare(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b;
    }
}

class MixedAnnotations {
    (:boring)
    function boringMethod(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a >= b || true;
    }

    (:boring)
    const limit = 1 < 2;

    function kept(a as Lang.Number, b as Lang.Number) as Lang.Boolean {
        return a != b;
    }
}
