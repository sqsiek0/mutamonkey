function guards(value, other, ready) {
    // if (value != null)
    var text = "😀 if (null == value)";
    if (value != null) {
        if (!(null == (other))) { return 1; }
    } else if (ready and (((value) ==
        (null)) or (other != null))) {
        return 2;
    }

    if (ready&&(null != value)||!(other == null)) { return 3; }
    if (lookup(")", '(') != null) { return 4; }
    if (value == null/* outside the comparison */) { return 5; }
    if (value /* keep this comment */ != null) { return 6; }
    if ((ready)and(value)!=(null)or(ready)) { return 7; }
    if (null == (other /* keep this comment too */)) { return 8; }
    if (accepts(value != null)) { return 7; }
    if ((value == null) == ready) { return 8; }
    if (null == null || value != other) { return 9; }
    while (value == null) { break; }
    var present = value != null;
    return value == null ? 10 : 11;
}

function supportsTimestamp(obj) {
    return obj has :timestamp;
}

(:test)
function nativeTest(logger) {
    if (logger != null) { return true; }
    return false;
}
