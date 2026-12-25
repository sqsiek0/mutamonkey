using Toybox.Lang;
using Toybox.Test;

(:test)
function plain_at_least(logger as Test.Logger) as Lang.Boolean {
    return Plain.atLeast(2, 2) && !Plain.atLeast(1, 2);
}
