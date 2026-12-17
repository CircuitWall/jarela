import JarelaKit
import Observation
import SwiftUI
import UIKit
import WebKit

/// Hosts the Jarela web UI. The web app owns every screen and the notification/location policy; this class
/// only replaces the browser APIs underneath it (see `ShellScript`) so each effect happens once, natively.
/// One instance lives for the whole app so the page, its stream and its state survive tab and sheet changes.
@MainActor
@Observable
final class WebShell: NSObject {
    private(set) var isReady = false
    private(set) var loadError: String?
    /// Whether the page's `theme-color` is dark: drives the status bar so it stays readable, as the PWA's manifest does.
    private(set) var pageIsDark: Bool?
    /// Spike evidence: how many `new Notification(...)` calls reached native, and under which tags.
    private(set) var notifyTags: [String] = []

    @ObservationIgnored var onNotify: ((LocalNotification) -> Void)?
    @ObservationIgnored var onNotificationClosed: ((String) -> Void)?
    /// The page called `Notification.requestPermission()`; answer with `answerPermission` once iOS has.
    @ObservationIgnored var onPermissionRequest: ((Int) -> Void)?
    @ObservationIgnored let webView: WKWebView
    @ObservationIgnored private(set) var server: URL?
    @ObservationIgnored private let location = ShellLocation()
    @ObservationIgnored private var probed = false
    @ObservationIgnored private var permission: NotificationPermission = .notDetermined
    @ObservationIgnored private var themeObservation: NSKeyValueObservation?

    override init() {
        let configuration = WKWebViewConfiguration()
        let handler = ScriptHandler()
        configuration.userContentController.add(handler, name: "jarela")
        configuration.userContentController.addUserScript(
            WKUserScript(source: ShellScript.source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        configuration.allowsInlineMediaPlayback = true
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        handler.target = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // Match the installed PWA: the page already pads itself with env(safe-area-inset-*) (viewport-fit=cover),
        // so the scroll view must add nothing on top. Do NOT fake standalone mode: app/layout.tsx corrects an iOS
        // home-screen viewport bug that a full-bleed web view does not have.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsLinkPreview = false
        themeObservation = webView.observe(\.themeColor, options: [.initial, .new]) { [weak self] view, _ in
            var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
            let resolved = view.themeColor?.resolvedColor(with: view.traitCollection)
            let known = resolved?.getRed(&r, green: &g, blue: &b, alpha: &a) ?? false
            let (red, green, blue) = (Double(r), Double(g), Double(b))
            Task { @MainActor in self?.applyTheme(known ? (red, green, blue) : nil) }
        }
        #if DEBUG
        webView.isInspectable = true
        #endif
        location.deliver = { [weak self] script in self?.run(script) }
    }

    // MARK: Control

    func load(_ url: URL) {
        server = url
        if webView.url.map({ isSameOrigin($0) }) != true {
            loadError = nil
            webView.load(URLRequest(url: url))
        }
    }

    /// `WKWebView.reload()` does nothing without a committed page (a failed first load, a terminated web
    /// content process), so a retry in those states loads the server again instead.
    func reload() {
        let failed = loadError != nil
        loadError = nil
        if let server, failed || webView.url == nil {
            webView.load(URLRequest(url: server))
        } else {
            webView.reload()
        }
    }

    /// Drops the page, so a disconnected or failed connection leaves no live stream, notifications or
    /// location watch for the previous server running in a hidden web view.
    func unload() {
        server = nil
        loadError = nil
        isReady = false
        if let blank = URL(string: "about:blank") { webView.load(URLRequest(url: blank)) }
    }

    /// What iOS currently allows. The page must see the truth: the injected script starts every future page
    /// load with this value, and the page that is open now is told straight away.
    func setPermission(_ state: NotificationPermission) {
        guard state != permission else { return }
        permission = state
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.addUserScript(
            WKUserScript(source: ShellScript.script(permission: state), injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        run(ShellScript.setPermission(state))
    }

    func answerPermission(id: Int, state: NotificationPermission) {
        permission = state
        run(ShellScript.permissionResult(id: id, permission: state))
    }

    /// The user tapped a banner the page raised: the page runs its own click handler (focus the agent).
    func clickNotification(tag: String) { run(ShellScript.notificationClicked(tag: tag)) }

    fileprivate func run(_ script: String) { webView.evaluateJavaScript(script, completionHandler: nil) }

    // MARK: Messages from the page

    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, isTrusted(message.frameInfo.securityOrigin),
              let decoded = ShellMessage.decode(message.body) else { return }
        switch decoded {
        case .notify(let note):
            notifyTags.append(note.tag ?? "")
            onNotify?(note.localNotification(fallbackID: "shell-\(UUID().uuidString)"))
        case .notificationClose(let tag):
            onNotificationClosed?(tag)
        case .geolocation(let id, let watch, let highAccuracy):
            location.request(id: id, watch: watch, highAccuracy: highAccuracy)
        case .geolocationClear(let id):
            location.clear(id: id)
        case .permissionRequest(let id):
            onPermissionRequest?(id)
        }
    }

    // MARK: Origin checks

    private func isTrusted(_ origin: WKSecurityOrigin) -> Bool {
        guard let server else { return false }
        return ShellOrigin.isTrusted(
            scheme: origin.protocol, host: origin.host, port: origin.port == 0 ? nil : origin.port, server: server
        )
    }

    fileprivate func isSameOrigin(_ url: URL) -> Bool {
        guard let server, let scheme = url.scheme, let host = url.host else { return false }
        return ShellOrigin.isTrusted(scheme: scheme, host: host, port: url.port, server: server)
    }

    private func applyTheme(_ rgb: (Double, Double, Double)?) {
        guard let rgb else {
            pageIsDark = nil
            webView.underPageBackgroundColor = .systemBackground
            return
        }
        pageIsDark = ShellTheme.isDark(red: rgb.0, green: rgb.1, blue: rgb.2)
        webView.underPageBackgroundColor = UIColor(red: rgb.0, green: rgb.1, blue: rgb.2, alpha: 1)
    }

    fileprivate func setReady(_ ready: Bool) {
        isReady = ready
    }
}

/// `WKUserContentController` retains its handlers strongly; the weak target keeps the shell free to deinit.
@MainActor
private final class ScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WebShell?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.receive(message)
    }
}

// MARK: Navigation

extension WebShell: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        setReady(true)
        #if DEBUG
        runProbeIfRequested()
        #endif
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        loadFailed(error)
    }

    /// A navigation the shell or the page cancelled (an external link opened in Safari, a superseded load)
    /// is not a failure; showing the error overlay over a working page would hide it.
    private func loadFailed(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain", nsError.code == 102 { return } // frame load interrupted
        loadError = error.localizedDescription
        setReady(false)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        setReady(false)
        reload()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = navigationAction.request.url else { return .allow }
        // Only the main frame and new windows leave the app; an iframe the page embeds loads where it is.
        if let target = navigationAction.targetFrame, !target.isMainFrame { return .allow }
        if ["about", "blob", "data"].contains(url.scheme) || isSameOrigin(url) { return .allow }
        // Anything off the user's server (docs, provider consoles) opens in the system browser.
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        return .cancel
    }
}

// MARK: Popups and permissions

extension WebShell: WKUIDelegate {
    /// `window.open` and `target="_blank"`. Without a delegate WebKit drops them silently.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        if isSameOrigin(url) {
            webView.load(navigationAction.request)
        } else {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
        return nil
    }

    /// Voice capture: the page may use the microphone only on the user's own server. iOS still asks the user once.
    func webView(
        _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        isTrusted(origin) ? .grant : .deny
    }
}

// MARK: SwiftUI host

struct WebShellView: UIViewRepresentable {
    let shell: WebShell
    func makeUIView(context: Context) -> WebShellContainer { WebShellContainer(webView: shell.webView) }
    func updateUIView(_ view: WebShellContainer, context: Context) {}
    static func dismantleUIView(_ view: WebShellContainer, coordinator: ()) { view.release() }
}

/// A stable parent for the app's one long-lived web view. SwiftUI may rebuild the representable at any time;
/// the web view is moved explicitly, never owned by SwiftUI, and only the container that currently holds it
/// may detach it. Handing the shared `WKWebView` straight to SwiftUI let an old host's teardown race a new
/// host's setup while a touch was in flight (suspected cause of a UIKit gesture crash, see ADR-0154).
final class WebShellContainer: UIView {
    private let webView: WKWebView

    init(webView: WKWebView) {
        self.webView = webView
        super.init(frame: .zero)
        webView.removeFromSuperview()
        webView.frame = bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addSubview(webView)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    func release() {
        if webView.superview === self { webView.removeFromSuperview() }
    }
}

// MARK: Spike probe (debug builds, `-JarelaProbe` launch argument)

#if DEBUG
extension WebShell {
    /// Prints one `JARELA_PROBE` line with facts about WebKit and the bridge, for the ADR. It only reads:
    /// no run is submitted and no location is posted to the server.
    fileprivate func runProbeIfRequested() {
        guard !probed, ProcessInfo.processInfo.arguments.contains("-JarelaProbe") else { return }
        probed = true
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(5)) // let the web app mount and subscribe on its own
            guard let self else { return }
            let body = """
            const out = {
              original: window.__jarelaNative && window.__jarelaNative.original,
              installed: window.__jarelaNative && window.__jarelaNative.installed,
              permission: typeof Notification === 'function' ? Notification.permission : 'none',
              standalone: navigator.standalone === true,
              path: location.pathname,
              title: document.title,
              ua: navigator.userAgent
            };
            out.sse = await new Promise((resolve) => {
              const es = new EventSource('/api/v1/events?since=' + Date.now());
              const t = setTimeout(() => { es.close(); resolve('timeout'); }, 6000);
              es.onopen = () => { clearTimeout(t); es.close(); resolve('open'); };
              es.onerror = () => { clearTimeout(t); es.close(); resolve('error'); };
            });
            new Notification('Jarela probe', { body: 'spike probe', tag: 'probe:1' });
            out.geo = await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
              (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy }),
              (e) => resolve({ error: e.code, message: e.message }), {}));
            return JSON.stringify(out);
            """
            do {
                let result = try await self.webView.callAsyncJavaScript(body, contentWorld: .page)
                let line = "\(result as? String ?? "nil") nativeNotifyTags=\(self.notifyTags)"
                NSLog("JARELA_PROBE %@", line)
                // The simulator shares the host file system; this is how the spike reads its own result.
                try? line.write(toFile: "/tmp/jarela-probe.json", atomically: true, encoding: .utf8)
            } catch {
                NSLog("JARELA_PROBE_ERROR %@", error.localizedDescription)
                try? "ERROR \(error.localizedDescription)".write(toFile: "/tmp/jarela-probe.json", atomically: true, encoding: .utf8)
            }
        }
    }
}
#endif
