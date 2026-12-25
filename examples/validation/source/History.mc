using Toybox.Lang;

// Zakres celowo niepokryty: żaden test nie wywołuje tych funkcji, więc ich mutanty przechodzą wszystkie testy
// (Survived) i obniżają mutation score. Tak wygląda kod, którego testy nie sięgają.
module History {
    // Średni czas interwału; zero, gdy nie było interwałów.
    function average(total as Lang.Number, count as Lang.Number) as Lang.Number {
        if (count == 0) {
            return 0;
        }
        return total / count;
    }

    // W tym tygodniu przebiegło więcej niż w poprzednim.
    function isImproving(thisWeek as Lang.Number, lastWeek as Lang.Number) as Lang.Boolean {
        return thisWeek > lastWeek;
    }

    // Przerwa jest wskazana po trzech dniach z rzędu albo po długim treningu.
    function needsRest(streak as Lang.Number, minutes as Lang.Number) as Lang.Boolean {
        return streak >= 3 || minutes > 90;
    }

    // Czas w pełnych minutach.
    function wholeMinutes(seconds as Lang.Number) as Lang.Number {
        return seconds / 60;
    }
}
