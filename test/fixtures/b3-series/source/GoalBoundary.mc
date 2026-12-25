using Toybox.Lang;

module GoalBoundary {
    function isReached(completed as Lang.Number, target as Lang.Number) as Lang.Boolean {
        return completed >= target;
    }
}
