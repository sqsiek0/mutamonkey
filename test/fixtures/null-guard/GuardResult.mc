using Toybox.Lang;

module GuardResult {
    function classify(value as Lang.Number or Null) as Lang.Number {
        if (value == null) {
            return 7;
        }
        return 9;
    }
}
