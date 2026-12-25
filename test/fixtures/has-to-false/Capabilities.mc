using Toybox.Lang;
using Toybox.System;

module Capabilities {
    // System has :getDeviceSettings
    const EXAMPLE = "System has :screenWidth";

    function supportsDisplay() as Lang.Boolean {
        return (System has :getDeviceSettings) &&
            !(System.getDeviceSettings() /* has :other */ has :screenWidth);
    }
}
