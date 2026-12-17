import Foundation
import JavaScriptCore
import Testing
@testable import JarelaKit

/// The shell script runs in a bare JavaScriptCore context with a fake `webkit.messageHandlers.jarela` channel,
/// so every test drives the same `Notification` / `navigator.geolocation` calls the web app makes
/// (`hooks/useEventNotifications.ts`, `hooks/useLocationSharing.ts`) and reads what native would receive.
private final class ShellPage: @unchecked Sendable {
    let context = JSContext()!
    private(set) var posted: [[String: Any]] = []
    private(set) var errors: [String] = []

    init(definingNotification: Bool = false, permission: NotificationPermission = .granted, script: String? = nil) {
        context.exceptionHandler = { [unowned self] _, exception in errors.append(exception?.toString() ?? "unknown") }
        context.evaluateScript("var window = this; var navigator = {}; var webkit = { messageHandlers: { jarela: {} } };")
        if definingNotification { context.evaluateScript("function Notification() {}") }
        let post: @convention(block) (JSValue) -> Void = { [unowned self] value in
            posted.append(value.toDictionary() as? [String: Any] ?? [:])
        }
        context.evaluateScript("webkit.messageHandlers.jarela")!.setObject(post, forKeyedSubscript: "postMessage" as NSString)
        context.evaluateScript(script ?? ShellScript.script(permission: permission))
    }

    @discardableResult func eval(_ js: String) -> JSValue { context.evaluateScript(js) }
    func messages(ofType type: String) -> [[String: Any]] { posted.filter { $0["type"] as? String == type } }
}

@Suite("Native shell: Notification replacement")
struct ShellNotificationTests {
    // The page must see the real iOS state: a user who denies the iOS prompt must not see "enabled" in the web UI.
    @Test func permissionIsWhatIOSReportsNotAlwaysGranted() {
        #expect(ShellPage(permission: .notDetermined).eval("Notification.permission").toString() == "default")
        #expect(ShellPage(permission: .denied).eval("Notification.permission").toString() == "denied")
        #expect(ShellPage(permission: .granted).eval("Notification.permission").toString() == "granted")
    }

    @Test func nativeCanUpdateThePermissionWhileThePageIsOpen() {
        let page = ShellPage(permission: .notDetermined)
        page.eval(ShellScript.setPermission(.denied))
        #expect(page.eval("Notification.permission").toString() == "denied")
        page.eval(ShellScript.setPermission(.granted))
        #expect(page.eval("Notification.permission").toString() == "granted")
        #expect(page.errors.isEmpty)
    }

    @Test func requestPermissionAsksNativeAndResolvesWithItsAnswer() {
        let page = ShellPage(permission: .notDetermined)
        page.eval("var answered = null; var viaPromise = null; Notification.requestPermission(function (p) { answered = p; }).then(function (p) { viaPromise = p; });")
        let requests = page.messages(ofType: "permissionRequest")
        #expect(requests.count == 1)
        let id = requests.first?["id"] as? Int ?? -1
        #expect(page.eval("answered").isNull == true)
        #expect(page.eval(ShellScript.permissionResult(id: id, permission: .granted)).toBool() == true)
        #expect(page.eval("answered").toString() == "granted")
        #expect(page.eval("viaPromise").toString() == "granted")
        #expect(page.eval("Notification.permission").toString() == "granted")
        // A late duplicate answer must not run the callback again.
        #expect(page.eval(ShellScript.permissionResult(id: id, permission: .denied)).toBool() == false)
        #expect(page.eval("Notification.permission").toString() == "granted")
    }

    @Test func aDeniedPromptReachesThePageAsDenied() {
        let page = ShellPage(permission: .notDetermined)
        page.eval("var viaPromise = null; Notification.requestPermission().then(function (p) { viaPromise = p; });")
        let id = page.messages(ofType: "permissionRequest").first?["id"] as? Int ?? -1
        _ = page.eval(ShellScript.permissionResult(id: id, permission: .denied))
        #expect(page.eval("viaPromise").toString() == "denied")
        #expect(page.eval("Notification.permission").toString() == "denied")
    }

    @Test func nothingReachesNativeUnlessPermissionIsGranted() {
        for state in [NotificationPermission.notDetermined, .denied] {
            let page = ShellPage(permission: state)
            page.eval(#"new Notification("t", { tag: "run:1" });"#)
            #expect(page.messages(ofType: "notify").isEmpty, "\(state)")
        }
    }

    // The exact call shape in hooks/useEventNotifications.ts handleEvent().
    @Test func oneWebNotificationIsExactlyOneNativeMessage() {
        let page = ShellPage()
        page.eval(#"var n = new Notification("Agent replied", { body: "Done\n\nPreview", tag: "run:t1", icon: "/icon-192.png" });"#)
        let sent = page.messages(ofType: "notify")
        #expect(sent.count == 1)
        #expect(sent.first?["title"] as? String == "Agent replied")
        #expect(sent.first?["body"] as? String == "Done\n\nPreview")
        #expect(sent.first?["tag"] as? String == "run:t1")
        #expect(page.posted.count == 1)
    }

    @Test func optionsAreOptional() {
        let page = ShellPage()
        page.eval(#"new Notification("Just a title");"#)
        let sent = page.messages(ofType: "notify")
        #expect(sent.count == 1)
        #expect(sent.first?["body"] as? String == "")
        #expect(sent.first?["tag"] as? String == "")
    }

    @Test func tappingRunsTheWebClickHandlerExactlyOnce() {
        let page = ShellPage()
        page.eval(#"var hits = 0; var n = new Notification("t", { tag: "run:a" }); n.onclick = function (e) { hits++; n.close(); };"#)
        #expect(page.eval(ShellScript.notificationClicked(tag: "run:a")).toBool() == true)
        #expect(page.eval("hits").toInt32() == 1)
        // The web handler closes the notification, so a second tap on a stale banner finds nothing to run.
        #expect(page.eval(ShellScript.notificationClicked(tag: "run:a")).toBool() == false)
        #expect(page.eval("hits").toInt32() == 1)
        #expect(page.messages(ofType: "notifyClose").count == 1)
    }

    @Test func aNewerNotificationWithTheSameTagOwnsTheTap() {
        let page = ShellPage()
        page.eval(#"var which = ""; var a = new Notification("1", { tag: "x" }); a.onclick = function () { which = "a"; };"#)
        page.eval(#"var b = new Notification("2", { tag: "x" }); b.onclick = function () { which = "b"; };"#)
        page.eval(ShellScript.notificationClicked(tag: "x"))
        #expect(page.eval("which").toString() == "b")
    }

    @Test func closingAReplacedNotificationDoesNotRemoveTheNewerBanner() {
        let page = ShellPage()
        page.eval(#"var a = new Notification("1", { tag: "x" }); var b = new Notification("2", { tag: "x" }); a.close();"#)
        #expect(page.messages(ofType: "notifyClose").isEmpty)
        page.eval("b.close();")
        #expect(page.messages(ofType: "notifyClose").count == 1)
    }

    @Test func tappingAnUnknownTagIsHarmless() {
        let page = ShellPage()
        #expect(page.eval(ShellScript.notificationClicked(tag: "never-created")).toBool() == false)
        #expect(page.errors.isEmpty)
    }

    @Test func tagsWithQuotesAndBackslashesSurviveTheRoundTrip() {
        let page = ShellPage()
        let tag = #"bridge:a"b\c'd</script>:e"#
        page.context.setObject(tag, forKeyedSubscript: "weirdTag" as NSString)
        page.eval(#"var hits = 0; var n = new Notification("t", { tag: weirdTag }); n.onclick = function () { hits++; };"#)
        page.eval(ShellScript.notificationClicked(tag: tag))
        #expect(page.eval("hits").toInt32() == 1)
        #expect(page.errors.isEmpty)
    }

    @Test func injectingTheScriptTwiceDoesNotWrapItTwice() {
        let page = ShellPage()
        page.eval(ShellScript.source)
        page.eval(#"new Notification("once", { tag: "t" });"#)
        #expect(page.messages(ofType: "notify").count == 1)
    }

    @Test func recordsWhatTheWebViewOfferedBeforeTheShellReplacedIt() {
        let bare = ShellPage()
        #expect(bare.eval("window.__jarelaNative.original.notification").toString() == "undefined")
        #expect(bare.eval("window.__jarelaNative.original.geolocation").toString() == "undefined")
        let native = ShellPage(definingNotification: true)
        #expect(native.eval("window.__jarelaNative.original.notification").toString() == "function")
    }

    // A page-level `function Notification` is a non-configurable global: defineProperty throws on it.
    // The shim must still install (by assignment) and must report whether it did.
    @Test func replacesAnExistingNonConfigurableNotificationAndSaysSo() {
        let page = ShellPage(definingNotification: true)
        #expect(page.errors.isEmpty)
        #expect(page.eval("window.__jarelaNative.installed.notification").toBool() == true)
        #expect(page.eval("window.__jarelaNative.installed.geolocation").toBool() == true)
        page.eval(#"new Notification("replaced", { tag: "t" });"#)
        #expect(page.messages(ofType: "notify").count == 1)
    }

    @Test func aThrowingClickHandlerDoesNotEscapeIntoNative() {
        let page = ShellPage()
        page.eval(#"var n = new Notification("t", { tag: "boom" }); n.onclick = function () { throw new Error("web bug"); };"#)
        _ = page.eval(ShellScript.notificationClicked(tag: "boom"))
        #expect(page.errors.isEmpty)
    }
}

@Suite("Native shell: geolocation replacement")
struct ShellGeolocationTests {
    @Test func aOneShotFixIsRequestedFromNativeAndResolvesOnce() {
        let page = ShellPage()
        page.eval("var got = []; navigator.geolocation.getCurrentPosition(function (p) { got.push(p); }, function () {}, { enableHighAccuracy: true });")
        let request = page.messages(ofType: "geo")
        #expect(request.count == 1)
        #expect(request.first?["watch"] as? Bool == false)
        #expect(request.first?["highAccuracy"] as? Bool == true)
        let id = request.first?["id"] as? Int ?? -1

        #expect(page.eval(ShellScript.geolocationResult(id: id, latitude: 51.5, longitude: -0.12, accuracy: 12, timestampMs: 1_700_000_000_000)).toBool() == true)
        #expect(page.eval("got.length").toInt32() == 1)
        #expect(page.eval("got[0].coords.latitude").toDouble() == 51.5)
        #expect(page.eval("got[0].coords.longitude").toDouble() == -0.12)
        #expect(page.eval("got[0].coords.accuracy").toDouble() == 12)
        #expect(page.eval("got[0].timestamp").toDouble() == 1_700_000_000_000)
        // A one-shot request is finished after its answer; a late duplicate must not fire it again.
        #expect(page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 1, accuracy: 1, timestampMs: 1)).toBool() == false)
        #expect(page.eval("got.length").toInt32() == 1)
    }

    @Test func aWatchKeepsReceivingUntilItIsCleared() {
        let page = ShellPage()
        page.eval("var fixes = 0; var watchId = navigator.geolocation.watchPosition(function () { fixes++; });")
        let request = page.messages(ofType: "geo")
        #expect(request.first?["watch"] as? Bool == true)
        let id = request.first?["id"] as? Int ?? -1
        #expect(page.eval("watchId").toInt32() == Int32(id))

        _ = page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 2, accuracy: 3, timestampMs: 4))
        _ = page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 2, accuracy: 3, timestampMs: 5))
        #expect(page.eval("fixes").toInt32() == 2)

        page.eval("navigator.geolocation.clearWatch(watchId);")
        #expect(page.messages(ofType: "geoClear").count == 1)
        #expect(page.messages(ofType: "geoClear").first?["id"] as? Int == id)
        #expect(page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 2, accuracy: 3, timestampMs: 6)).toBool() == false)
        #expect(page.eval("fixes").toInt32() == 2)
    }

    @Test func requestsGetDistinctIDs() {
        let page = ShellPage()
        page.eval("navigator.geolocation.getCurrentPosition(function () {}); navigator.geolocation.watchPosition(function () {});")
        let ids = page.messages(ofType: "geo").compactMap { $0["id"] as? Int }
        #expect(ids.count == 2)
        #expect(Set(ids).count == 2)
    }

    @Test func aDeniedPermissionReachesTheErrorCallbackWithTheStandardCode() {
        let page = ShellPage()
        page.eval("var err = null; navigator.geolocation.getCurrentPosition(function () {}, function (e) { err = e; });")
        let id = page.messages(ofType: "geo").first?["id"] as? Int ?? -1
        #expect(page.eval(ShellScript.geolocationError(id: id, code: .permissionDenied, message: "Location is turned off for Jarela.")).toBool() == true)
        #expect(page.eval("err.code").toInt32() == 1)
        #expect(page.eval("err.message").toString() == "Location is turned off for Jarela.")
    }

    @Test func aMissingErrorCallbackIsFine() {
        let page = ShellPage()
        page.eval("navigator.geolocation.getCurrentPosition(function () {});")
        let id = page.messages(ofType: "geo").first?["id"] as? Int ?? -1
        _ = page.eval(ShellScript.geolocationError(id: id, code: .positionUnavailable, message: "no fix"))
        #expect(page.errors.isEmpty)
    }

    @Test func aThrowingSuccessCallbackDoesNotStopTheNextFix() {
        let page = ShellPage()
        page.eval("var fixes = 0; var n = 0; navigator.geolocation.watchPosition(function () { n++; if (n === 1) throw new Error('web bug'); fixes++; });")
        let id = page.messages(ofType: "geo").first?["id"] as? Int ?? -1
        _ = page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 2, accuracy: 3, timestampMs: 4))
        _ = page.eval(ShellScript.geolocationResult(id: id, latitude: 1, longitude: 2, accuracy: 3, timestampMs: 5))
        #expect(page.eval("fixes").toInt32() == 1)
        #expect(page.errors.isEmpty)
    }
}

@Suite("Native shell: messages from the page")
struct ShellMessageTests {
    @Test func decodesANotification() {
        let body: [String: Any] = ["type": "notify", "title": "T", "body": "B", "tag": "run:1", "icon": "/i.png"]
        #expect(ShellMessage.decode(body) == .notify(ShellNotification(title: "T", body: "B", tag: "run:1")))
    }

    @Test func anEmptyTagMeansNoTag() {
        let body: [String: Any] = ["type": "notify", "title": "T", "body": "", "tag": ""]
        #expect(ShellMessage.decode(body) == .notify(ShellNotification(title: "T", body: "", tag: nil)))
    }

    // ADR-0155: the page must not be able to reach the device secret or trigger an unlock. There is no such
    // message, so every plausible attacker spelling is dropped, and the supported set is exactly what it was.
    @Test func thePageCannotReachTheDeviceSecretOrTriggerAnUnlock() {
        let attempts: [[String: Any]] = [
            ["type": "deviceSecret"], ["type": "deviceSecret", "id": 1], ["type": "unlock"], ["type": "enrol"],
            ["type": "enroll", "pin": "135790"], ["type": "deviceUnlock", "device_id": "x", "secret": "y"],
            ["type": "keychain"], ["type": "faceID"], ["type": "screenUnlock"],
        ]
        for body in attempts { #expect(ShellMessage.decode(body) == nil, "\(body)") }
    }

    @Test func theInjectedScriptHasNoEntryPointForTheDeviceSecret() {
        let script = ShellScript.script(permission: .granted).lowercased()
        for word in ["deviceunlock", "devicesecret", "keychain", "faceid", "device-unlock", "enrol"] {
            #expect(!script.contains(word), "\(word)")
        }
    }

    @Test func decodesGeolocationRequestsAndClears() {
        #expect(ShellMessage.decode(["type": "geo", "id": 3, "watch": true, "highAccuracy": false]) == .geolocation(id: 3, watch: true, highAccuracy: false))
        #expect(ShellMessage.decode(["type": "geoClear", "id": 3]) == .geolocationClear(id: 3))
        #expect(ShellMessage.decode(["type": "notifyClose", "tag": "run:1"]) == .notificationClose(tag: "run:1"))
        #expect(ShellMessage.decode(["type": "permissionRequest", "id": 4]) == .permissionRequest(id: 4))
    }

    @Test func malformedOrUnknownMessagesAreIgnored() {
        let bodies: [[String: Any]] = [
            ["type": "notify"],
            ["type": "notify", "title": 7],
            ["type": "geo", "watch": true],
            ["type": "geoClear"],
            ["type": "permissionRequest"],
            ["type": "something-new"],
            ["nothing": "here"],
        ]
        for body in bodies { #expect(ShellMessage.decode(body) == nil, "\(body)") }
    }

    @Test func aBodyThatIsNotADictionaryIsIgnored() {
        #expect(ShellMessage.decode("a string") == nil)
        #expect(ShellMessage.decode(42) == nil)
    }
}

@Suite("Native shell: only the user's server may talk to native")
struct ShellOriginTests {
    private let server = URL(string: "https://mac.tail1234.ts.net")!

    @Test func theConfiguredOriginIsTrustedIncludingDefaultPorts() {
        #expect(ShellOrigin.isTrusted(scheme: "https", host: "mac.tail1234.ts.net", port: nil, server: server))
        #expect(ShellOrigin.isTrusted(scheme: "HTTPS", host: "MAC.tail1234.ts.net", port: 443, server: server))
        let local = URL(string: "http://localhost:8000")!
        #expect(ShellOrigin.isTrusted(scheme: "http", host: "localhost", port: 8000, server: local))
    }

    @Test func anyOtherHostSchemeOrPortIsRefused() {
        #expect(!ShellOrigin.isTrusted(scheme: "https", host: "evil.example", port: nil, server: server))
        #expect(!ShellOrigin.isTrusted(scheme: "https", host: "mac.tail1234.ts.net.evil.example", port: nil, server: server))
        #expect(!ShellOrigin.isTrusted(scheme: "http", host: "mac.tail1234.ts.net", port: nil, server: server))
        #expect(!ShellOrigin.isTrusted(scheme: "https", host: "mac.tail1234.ts.net", port: 8443, server: server))
        let local = URL(string: "http://localhost:8000")!
        #expect(!ShellOrigin.isTrusted(scheme: "http", host: "localhost", port: 3000, server: local))
    }
}

@Suite("Native shell: one owner per notification")
struct ShellOwnershipTests {
    @Test func theTagIsTheIdentifierSoARepeatReplacesInsteadOfStacking() {
        let note = ShellNotification(title: "A replied", body: "Hello", tag: "run:t1")
        #expect(note.localNotification(fallbackID: "shell-1").id == "run:t1")
        #expect(ShellNotification(title: "t", body: "b", tag: nil).localNotification(fallbackID: "shell-1").id == "shell-1")
    }

    @Test func theBodyIsCollapsedAndBoundedLikeEveryOtherBanner() {
        let long = String(repeating: "word ", count: 80)
        let local = ShellNotification(title: "t", body: "line one\n\n" + long, tag: nil).localNotification(fallbackID: "x")
        #expect(local.body.count <= NotificationPlanner.bodyLimit)
        #expect(!local.body.contains("\n"))
    }
}

@Suite("Native shell: status bar follows the page theme")
struct ShellThemeTests {
    // The web app writes <meta name="theme-color"> from its theme (app/layout.tsx); the PWA manifest gives
    // the installed app the same bar colour. The shell has to derive readable status-bar text itself.
    @Test func darkPagesWantLightStatusText() {
        #expect(ShellTheme.isDark(red: 0, green: 0, blue: 0) == true)
        #expect(ShellTheme.isDark(red: 0.04, green: 0.06, blue: 0.08) == true)
        #expect(ShellTheme.isDark(red: 0.1, green: 0.1, blue: 0.3) == true)
    }

    @Test func lightPagesWantDarkStatusText() {
        #expect(ShellTheme.isDark(red: 1, green: 1, blue: 1) == false)
        #expect(ShellTheme.isDark(red: 0.95, green: 0.96, blue: 0.98) == false)
        #expect(ShellTheme.isDark(red: 1, green: 0.9, blue: 0.2) == false)
    }

    @Test func perceivedBrightnessNotAverageDecidesTheMidtones() {
        // Pure green is bright to the eye (0.587 weight); pure blue is dark (0.114).
        #expect(ShellTheme.isDark(red: 0, green: 1, blue: 0) == false)
        #expect(ShellTheme.isDark(red: 0, green: 0, blue: 1) == true)
    }

    @Test func outOfRangeOrNonFiniteComponentsAreClampedNotTrusted() {
        #expect(ShellTheme.isDark(red: -3, green: -3, blue: -3) == true)
        #expect(ShellTheme.isDark(red: 9, green: 9, blue: 9) == false)
        #expect(ShellTheme.isDark(red: .nan, green: 0, blue: 0) == true)
    }
}
