using Toybox.Lang;

module Series {
    function isPositive(n as Lang.Number) as Lang.Boolean {
        return n >= 1;
    }

    function canAfford(balance as Lang.Number, price as Lang.Number) as Lang.Boolean {
        return balance >= price;
    }

    // Mutant `>` nigdy nie wychodzi z pętli przy start == floor: wartość tylko maleje.
    function stepsDownTo(start as Lang.Number, floor as Lang.Number) as Lang.Number {
        var value = start;
        var steps = 0;
        while (!(value >= floor)) {
            value -= 1;
            steps += 1;
        }
        return steps;
    }
}
