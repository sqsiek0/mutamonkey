using Toybox.Lang;
using Toybox.Test;

(:test)
function goal_at_threshold(logger as Test.Logger) as Lang.Boolean {
    logger.debug("B3 boundary completed=5 target=5 expected=true");
    return GoalBoundary.isReached(5, 5);
}
