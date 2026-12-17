import Foundation

// The native shell hosts the web UI in a web view and replaces browser APIs the web app already calls
// (`Notification`, `navigator.geolocation`) with native-backed versions. The web code keeps the policy
// (what to notify, when to share a location) and native only delivers, so each effect happens once.
// Nothing here imports WebKit: the script is plain JavaScript and the messages are plain dictionaries,
// so `swift test` exercises all of it, including the script itself in JavaScriptCore.

// MARK: Messages from the page

public struct ShellNotification: Equatable, Sendable {
    public var title: String
    public var body: String
    /// The web app's own dedupe key (`run:<thread>`, `task:<id>`, ...). Nil when the page set none.
    public var tag: String?

    public init(title: String, body: String, tag: String?) {
        self.title = title
        self.body = body
        self.tag = tag
    }

    /// The tag is the identifier, so a repeated event replaces its banner instead of stacking a second one.
    public func localNotification(fallbackID: String) -> LocalNotification {
        LocalNotification(id: tag ?? fallbackID, title: title, body: NotificationPlanner.truncate(body), pageTag: tag)
    }
}

/// What the page may see as `Notification.permission`. It mirrors iOS, so a user who denies the iOS prompt does
/// not see "enabled" in the web UI. The raw values are the Web Notifications API's strings.
public enum NotificationPermission: String, Sendable {
    case granted
    case denied
    case notDetermined = "default"
}

public enum ShellMessage: Equatable, Sendable {
    case notify(ShellNotification)
    case notificationClose(tag: String)
    case geolocation(id: Int, watch: Bool, highAccuracy: Bool)
    case geolocationClear(id: Int)
    case permissionRequest(id: Int)

    /// Decodes a `WKScriptMessage.body`. Anything malformed or unknown is dropped: the page is not trusted
    /// to be well-formed, and a bad message must never reach a native API.
    public static func decode(_ body: Any) -> ShellMessage? {
        guard let dict = body as? [String: Any], let type = dict["type"] as? String else { return nil }
        switch type {
        case "notify":
            guard let title = dict["title"] as? String else { return nil }
            let tag = (dict["tag"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            return .notify(ShellNotification(title: title, body: dict["body"] as? String ?? "", tag: tag))
        case "notifyClose":
            guard let tag = dict["tag"] as? String, !tag.isEmpty else { return nil }
            return .notificationClose(tag: tag)
        case "geo":
            guard let id = dict["id"] as? Int else { return nil }
            return .geolocation(id: id, watch: dict["watch"] as? Bool ?? false, highAccuracy: dict["highAccuracy"] as? Bool ?? false)
        case "geoClear":
            guard let id = dict["id"] as? Int else { return nil }
            return .geolocationClear(id: id)
        case "permissionRequest":
            guard let id = dict["id"] as? Int else { return nil }
            return .permissionRequest(id: id)
        default:
            return nil
        }
    }
}

public enum ShellTheme {
    /// Whether a page colour is dark, so the shell can pick readable status-bar text. Components are 0...1 and
    /// are clamped (a non-finite one counts as 0). Perceived brightness (Rec. 601 luma), not the plain average.
    public static func isDark(red: Double, green: Double, blue: Double) -> Bool {
        func clamp(_ value: Double) -> Double { value.isFinite ? min(max(value, 0), 1) : 0 }
        return 0.299 * clamp(red) + 0.587 * clamp(green) + 0.114 * clamp(blue) < 0.5
    }
}

public enum ShellOrigin {
    /// Only the server the user typed may talk to native. Messages from any other frame or origin are dropped.
    public static func isTrusted(scheme: String, host: String, port: Int?, server: URL) -> Bool {
        guard let serverScheme = server.scheme?.lowercased(), let serverHost = server.host?.lowercased() else { return false }
        let lowerScheme = scheme.lowercased()
        return lowerScheme == serverScheme
            && host.lowercased() == serverHost
            && effectivePort(port, scheme: lowerScheme) == effectivePort(server.port, scheme: serverScheme)
    }

    private static func effectivePort(_ port: Int?, scheme: String) -> Int {
        if let port, port > 0 { return port }
        return scheme == "https" ? 443 : 80
    }
}

// MARK: Script injected into the page, and calls back into it

public enum ShellScript {
    public enum GeolocationErrorCode: Int, Sendable {
        case permissionDenied = 1, positionUnavailable = 2, timeout = 3
    }

    /// Injected at document start in the main frame. It records what the web view offered before replacing it
    /// (`window.__jarelaNative.original`), so the ADR can state facts about WebKit instead of beliefs.
    public static let source = script(permission: .notDetermined)

    /// The script with the page's initial `Notification.permission` set to what iOS reports right now.
    public static func script(permission: NotificationPermission) -> String {
        template.replacingOccurrences(of: "__INITIAL_PERMISSION__", with: permission.rawValue)
    }

    private static let template = #"""
    (function () {
      if (window.__jarelaNative) return;
      var original = { notification: typeof window.Notification, geolocation: typeof navigator.geolocation };

      function post(message) {
        try { window.webkit.messageHandlers.jarela.postMessage(message); } catch (e) { /* not inside the app */ }
      }

      // Notification: the web hook's `new Notification(title, { body, tag, icon })` becomes one native message,
      // but only while iOS has granted permission, exactly as a browser shows nothing when it is not granted.
      var instances = {};
      var permission = "__INITIAL_PERMISSION__";
      var permissionStates = { granted: true, denied: true, "default": true };
      var pendingPermission = {};
      var nextPermissionRequest = 1;
      function JarelaNotification(title, options) {
        options = options || {};
        this.title = String(title);
        this.body = options.body == null ? "" : String(options.body);
        this.tag = options.tag == null ? "" : String(options.tag);
        this.icon = options.icon == null ? "" : String(options.icon);
        this.onclick = null;
        if (permission !== "granted") return;
        if (this.tag) instances[this.tag] = this;
        post({ type: "notify", title: this.title, body: this.body, tag: this.tag, icon: this.icon });
      }
      JarelaNotification.prototype.close = function () {
        // Closing a notification a newer one with the same tag replaced must not remove the newer banner.
        if (!this.tag || instances[this.tag] !== this) return;
        delete instances[this.tag];
        post({ type: "notifyClose", tag: this.tag });
      };
      Object.defineProperty(JarelaNotification, "permission", { get: function () { return permission; } });
      // Asks iOS (the system prompt appears at most once); resolves with whatever iOS answers.
      JarelaNotification.requestPermission = function (callback) {
        return new Promise(function (resolve) {
          var id = nextPermissionRequest++;
          pendingPermission[id] = function (state) {
            if (typeof callback === "function") { try { callback(state); } catch (e) { /* page bug */ } }
            resolve(state);
          };
          post({ type: "permissionRequest", id: id });
        });
      };
      // A replacement can be refused (a non-configurable global); try assignment, and report what happened
      // instead of throwing, because a thrown error here would leave the page with no bridge at all.
      function install(target, name, value, define) {
        try { Object.defineProperty(target, name, define); } catch (e) { try { target[name] = value; } catch (e2) { /* refused */ } }
        return target[name] === value;
      }
      var installed = {
        notification: install(window, "Notification", JarelaNotification, { value: JarelaNotification, configurable: true, writable: true })
      };

      // Geolocation: requests go to CoreLocation; answers come back through __jarelaNative.geoResult/geoError.
      var requests = {};
      var nextRequest = 1;
      function start(success, error, options, watch) {
        if (typeof success !== "function") throw new TypeError("geolocation success callback must be a function");
        var id = nextRequest++;
        requests[id] = { success: success, error: typeof error === "function" ? error : null, watch: watch };
        post({ type: "geo", id: id, watch: watch, highAccuracy: !!(options && options.enableHighAccuracy) });
        return id;
      }
      var geolocation = {
        getCurrentPosition: function (success, error, options) { start(success, error, options, false); },
        watchPosition: function (success, error, options) { return start(success, error, options, true); },
        clearWatch: function (id) { delete requests[id]; post({ type: "geoClear", id: id }); }
      };
      installed.geolocation = install(navigator, "geolocation", geolocation, { value: geolocation, configurable: true });

      var api = {
        version: 1,
        original: original,
        installed: installed,
        setPermission: function (state) {
          if (!permissionStates[state]) return false;
          permission = state;
          return true;
        },
        permissionResult: function (id, state) {
          var resolve = pendingPermission[id];
          if (!resolve || !permissionStates[state]) return false;
          delete pendingPermission[id];
          permission = state;
          resolve(state);
          return true;
        },
        notificationClicked: function (tag) {
          var instance = instances[tag];
          if (!instance || typeof instance.onclick !== "function") return false;
          try { instance.onclick({ type: "click", target: instance }); } catch (e) { /* the web handler's bug stays in the page */ }
          return true;
        },
        geoResult: function (id, latitude, longitude, accuracy, timestamp) {
          var request = requests[id];
          if (!request) return false;
          if (!request.watch) delete requests[id];
          var position = {
            coords: { latitude: latitude, longitude: longitude, accuracy: accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
            timestamp: timestamp
          };
          try { request.success(position); } catch (e) { /* keep delivering later fixes */ }
          return true;
        },
        geoError: function (id, code, message) {
          var request = requests[id];
          if (!request) return false;
          if (!request.watch) delete requests[id];
          if (request.error) {
            try { request.error({ code: code, message: message, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }); } catch (e) { /* page bug */ }
          }
          return true;
        }
      };
      Object.defineProperty(window, "__jarelaNative", { value: api, configurable: true });
    })();
    """#

    /// A notification the user tapped. The page runs its own click handler (focus the agent), exactly as it
    /// does for a browser notification, so native never needs to know about agents or threads.
    public static func notificationClicked(tag: String) -> String {
        "window.__jarelaNative.notificationClicked(\(literal(tag)))"
    }

    /// iOS's current notification authorization, pushed into the page whenever it may have changed.
    public static func setPermission(_ permission: NotificationPermission) -> String {
        "window.__jarelaNative.setPermission(\(literal(permission.rawValue)))"
    }

    /// The answer to a page's `Notification.requestPermission()`.
    public static func permissionResult(id: Int, permission: NotificationPermission) -> String {
        "window.__jarelaNative.permissionResult(\(id), \(literal(permission.rawValue)))"
    }

    public static func geolocationResult(id: Int, latitude: Double, longitude: Double, accuracy: Double, timestampMs: Int64) -> String {
        "window.__jarelaNative.geoResult(\(id), \(number(latitude)), \(number(longitude)), \(number(accuracy)), \(timestampMs))"
    }

    public static func geolocationError(id: Int, code: GeolocationErrorCode, message: String) -> String {
        "window.__jarelaNative.geoError(\(id), \(code.rawValue), \(literal(message)))"
    }

    /// A JSON string is a valid JavaScript string literal, which keeps quotes, backslashes and `</script>` inert.
    static func literal(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
              let text = String(data: data, encoding: .utf8) else { return "\"\"" }
        return text
    }

    /// A non-finite coordinate stays visibly invalid (`NaN`) instead of becoming a plausible 0,0.
    static func number(_ value: Double) -> String { value.isFinite ? String(value) : "NaN" }
}
