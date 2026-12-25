using Toybox.Lang;

// Zakres pokryty testami. Każdy operator tego modułu ma w tests/IntervalsTest.mc test z przypadkiem granicznym
// i niegranicznym, więc każda zamiana katalogu initial-1 w tym pliku zmienia wynik swojego testu (Killed).
module Intervals {
    // Sekundy do końca kroku.
    function remaining(duration as Lang.Number, elapsed as Lang.Number) as Lang.Number {
        return duration - elapsed;
    }

    // Krok jest skończony, gdy upłynęło co najmniej duration sekund.
    function isDone(duration as Lang.Number, elapsed as Lang.Number) as Lang.Boolean {
        return elapsed >= duration;
    }

    // Krok trwa dłużej, niż powinien.
    function isOver(duration as Lang.Number, elapsed as Lang.Number) as Lang.Boolean {
        return elapsed > duration;
    }

    // Bieżący krok jest inny niż poprzedni.
    function stepChanged(current as Lang.Number, previous as Lang.Number) as Lang.Boolean {
        return current != previous;
    }

    // Łączny czas planu: repeats cykli, każdy z pracy i przerwy.
    function planSeconds(repeats as Lang.Number, work as Lang.Number, rest as Lang.Number) as Lang.Number {
        return repeats * (work + rest);
    }

    // Liczba pełnych rund, które mieszczą się w time sekundach.
    function fullRounds(time as Lang.Number, roundSeconds as Lang.Number) as Lang.Number {
        return time / roundSeconds;
    }

    // Sekundy pozostałe po pełnych rundach.
    function pastRounds(time as Lang.Number, roundSeconds as Lang.Number) as Lang.Number {
        return time % roundSeconds;
    }

    // Ostrzeżenie w ostatnich warn sekundach kroku, tylko dopóki krok trwa.
    function isWarning(duration as Lang.Number, elapsed as Lang.Number, warn as Lang.Number) as Lang.Boolean {
        return elapsed >= duration - warn && elapsed < duration;
    }

    // Sygnał na ostatnim powtórzeniu albo przy kroku krótszym niż 30 s.
    function needsBeep(index as Lang.Number, repeats as Lang.Number, seconds as Lang.Number) as Lang.Boolean {
        return index == repeats || seconds < 30;
    }

    // Sygnał dźwiękowy jest domyślnie włączony, a tryb podglądu nie zapisuje treningu.
    function beepEnabled() as Lang.Boolean {
        return true;
    }

    function savesWorkout() as Lang.Boolean {
        return false;
    }
}
