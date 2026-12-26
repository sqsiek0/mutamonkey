using Toybox.Lang;

// These functions deliberately have no tests. Their mutants survive
// and lower the mutation score.
module History {
    // Return zero when there are no intervals.
    function average(total as Lang.Number, count as Lang.Number) as Lang.Number {
        if (count == 0) {
            return 0;
        }
        return total / count;
    }

    // Compare this week with last week.
    function isImproving(thisWeek as Lang.Number, lastWeek as Lang.Number) as Lang.Boolean {
        return thisWeek > lastWeek;
    }

    // Rest after three consecutive days or a long workout.
    function needsRest(streak as Lang.Number, minutes as Lang.Number) as Lang.Boolean {
        return streak >= 3 || minutes > 90;
    }

    // Count whole minutes.
    function wholeMinutes(seconds as Lang.Number) as Lang.Number {
        return seconds / 60;
    }
}
