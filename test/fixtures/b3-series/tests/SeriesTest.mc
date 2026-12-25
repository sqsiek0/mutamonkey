using Toybox.Lang;
using Toybox.Test;

(:test)
function series_positive(logger as Test.Logger) as Lang.Boolean {
    return Series.isPositive(5);
}

(:test)
function series_afford(logger as Test.Logger) as Lang.Boolean {
    return Series.canAfford(10, 10);
}

(:test)
function series_steps(logger as Test.Logger) as Lang.Boolean {
    logger.debug("series_steps start=4 floor=4");
    return Series.stepsDownTo(4, 4) == 0;
}
