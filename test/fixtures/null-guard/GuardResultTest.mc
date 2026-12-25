using Toybox.Lang;
using Toybox.Test;

(:test)
function distinguishesNull(logger as Test.Logger) as Lang.Boolean {
    return GuardResult.classify(null) == 7 && GuardResult.classify(5) == 9;
}
