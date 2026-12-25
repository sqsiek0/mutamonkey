using Toybox.Lang;
using Toybox.Test;

// Test sklejania napisów. Mutant tego miejsca nie kompiluje się (CompileError), więc ten test nigdy nie biegnie
// na zmutowanym programie; w baseline i u mutantów innych miejsc przechodzi.
(:test)
function test_interval(logger as Test.Logger) as Lang.Boolean {
    return Caption.interval("Praca ", "3/8").equals("Praca 3/8");
}
