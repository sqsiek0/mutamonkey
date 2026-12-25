using Toybox.Application;
using Toybox.WatchUi;

class ValidationApp extends Application.AppBase {
    function initialize() {
        AppBase.initialize();
    }
    function getInitialView() {
        return [new WatchUi.View()];
    }
}
