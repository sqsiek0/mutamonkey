using Toybox.Application;
using Toybox.WatchUi;

class CatalogueApp extends Application.AppBase {
    function initialize() {
        AppBase.initialize();
    }
    function getInitialView() {
        return [new WatchUi.View()];
    }
}
