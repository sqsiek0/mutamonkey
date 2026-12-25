using Toybox.Lang;

// Sklejanie napisów plusem. Zamiana + na - nie przechodzi kontroli typów (operator - nie jest zdefiniowany dla
// napisów), więc kompilator odrzuca mutanta: dostaje CompileError, a testy nie są na nim uruchamiane.
module Caption {
    function interval(name as Lang.String, state as Lang.String) as Lang.String {
        return name + state;
    }
}
