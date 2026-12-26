using Toybox.Lang;
using Toybox.Test;

// This deliberately failing test stops the study at the baseline.
// The default Jungle file excludes this directory. The control case adds it
// to the source path in a project copy. See docs/validation.md.
(:test)
function always_fails(logger as Test.Logger) as Lang.Boolean {
    return false;
}
