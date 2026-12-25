using Toybox.Application;
using Toybox.WatchUi;

class SourceSelectionApp extends Application.AppBase {
    function initialize() {
        AppBase.initialize();
    }
    function getInitialView() {
        return [new WatchUi.View()];
    }
}
