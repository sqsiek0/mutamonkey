using Toybox.Lang;

// Znak spoza BMP przed operatorem: zakres tokena liczony w jednostkach UTF-16, nie w bajtach.
module Encodings {
    function check(flag as Lang.Boolean) as Lang.Boolean {
        var label = "🎯 głębia szczęścia";
        var ignored = label; // komentarz z >= oraz true
        return ((flag) == true);
    }
}
