using Toybox.Lang;
using Toybox.Test;

// This test passes on the baseline and on mutants in other files.
// The string subtraction mutant fails to compile before this test runs.
(:test)
function test_interval(logger as Test.Logger) as Lang.Boolean {
    return Caption.interval("Praca ", "3/8").equals("Praca 3/8");
}
