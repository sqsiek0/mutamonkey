using Toybox.Lang;
using Toybox.Test;

// Po jednym teście na funkcję z source/Intervals.mc. Każdy test zwraca false po zamianie któregokolwiek
// operatora w swojej funkcji: przypadek graniczny wykrywa zamianę na operator sąsiedni (>= na >),
// a niegraniczny na przeciwny (>= na <).
(:test)
function test_remaining(logger as Test.Logger) as Lang.Boolean {
    return Intervals.remaining(60, 45) == 15;
}

(:test)
function test_isDone(logger as Test.Logger) as Lang.Boolean {
    return Intervals.isDone(60, 60) && !Intervals.isDone(60, 59);
}

(:test)
function test_isOver(logger as Test.Logger) as Lang.Boolean {
    return Intervals.isOver(60, 61) && !Intervals.isOver(60, 60);
}

(:test)
function test_stepChanged(logger as Test.Logger) as Lang.Boolean {
    return Intervals.stepChanged(2, 1) && !Intervals.stepChanged(2, 2);
}

(:test)
function test_planSeconds(logger as Test.Logger) as Lang.Boolean {
    return Intervals.planSeconds(4, 30, 10) == 160;
}

(:test)
function test_fullRounds(logger as Test.Logger) as Lang.Boolean {
    return Intervals.fullRounds(100, 30) == 3;
}

(:test)
function test_pastRounds(logger as Test.Logger) as Lang.Boolean {
    return Intervals.pastRounds(100, 30) == 10;
}

(:test)
function test_isWarning(logger as Test.Logger) as Lang.Boolean {
    return Intervals.isWarning(60, 50, 10) && Intervals.isWarning(60, 55, 10) && !Intervals.isWarning(60, 49, 10) && !Intervals.isWarning(60, 60, 10);
}

(:test)
function test_needsBeep(logger as Test.Logger) as Lang.Boolean {
    return Intervals.needsBeep(3, 3, 45) && Intervals.needsBeep(2, 3, 20) && !Intervals.needsBeep(2, 3, 30) && !Intervals.needsBeep(2, 3, 45);
}

(:test)
function test_beepEnabled(logger as Test.Logger) as Lang.Boolean {
    return Intervals.beepEnabled();
}

(:test)
function test_savesWorkout(logger as Test.Logger) as Lang.Boolean {
    return !Intervals.savesWorkout();
}
