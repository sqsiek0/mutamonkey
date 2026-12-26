using Toybox.Lang;

// Replacing string concatenation with subtraction fails the type check.
// The compiler rejects this mutant before the tests can run.
module Caption {
    function interval(name as Lang.String, state as Lang.String) as Lang.String {
        return name + state;
    }
}
