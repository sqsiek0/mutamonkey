using Toybox.Lang;

// The tests cover boundary and non-boundary cases for each operator.
// Every initial-1 replacement in this module should fail a test.
module Intervals {
    // Seconds remaining in the step.
    function remaining(duration as Lang.Number, elapsed as Lang.Number) as Lang.Number {
        return duration - elapsed;
    }

    // The step ends as soon as the duration is reached.
    function isDone(duration as Lang.Number, elapsed as Lang.Number) as Lang.Boolean {
        return elapsed >= duration;
    }

    // Check whether the step has exceeded its duration.
    function isOver(duration as Lang.Number, elapsed as Lang.Number) as Lang.Boolean {
        return elapsed > duration;
    }

    // Compare consecutive steps.
    function stepChanged(current as Lang.Number, previous as Lang.Number) as Lang.Boolean {
        return current != previous;
    }

    // Each repetition includes work and rest.
    function planSeconds(repeats as Lang.Number, work as Lang.Number, rest as Lang.Number) as Lang.Number {
        return repeats * (work + rest);
    }

    // Count complete rounds.
    function fullRounds(time as Lang.Number, roundSeconds as Lang.Number) as Lang.Number {
        return time / roundSeconds;
    }

    // Seconds left over after complete rounds.
    function pastRounds(time as Lang.Number, roundSeconds as Lang.Number) as Lang.Number {
        return time % roundSeconds;
    }

    // Warn in the last few seconds while the step is still active.
    function isWarning(duration as Lang.Number, elapsed as Lang.Number, warn as Lang.Number) as Lang.Boolean {
        return elapsed >= duration - warn && elapsed < duration;
    }

    // Beep on the last repetition or for steps under 30 seconds.
    function needsBeep(index as Lang.Number, repeats as Lang.Number, seconds as Lang.Number) as Lang.Boolean {
        return index == repeats || seconds < 30;
    }

    // Sound defaults to on. Preview mode does not save a workout.
    function beepEnabled() as Lang.Boolean {
        return true;
    }

    function savesWorkout() as Lang.Boolean {
        return false;
    }
}
