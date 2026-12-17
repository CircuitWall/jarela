import Foundation
import JarelaKit
import Observation

/// App-wide state: the server address, the connection check, the web view, and approval alerts.
/// Every screen is the web UI. The one setting, the server address, is typed in the iOS Settings app
/// (`Settings.bundle`) and read from `UserDefaults`, so the app has no settings screen of its own.
@MainActor
@Observable
final class AppModel {
    enum Connection: Equatable {
        case unconfigured
        case checking
        case connected
        case failed(JarelaError)
    }

    /// Same key as `Settings.bundle/Root.plist`: iOS Settings writes it, this app reads and normalises it.
    /// Plain UserDefaults is free-account safe (no App Groups, no keychain sharing). The one secret the app holds,
    /// the Face ID unlock credential, is in the Keychain (`DeviceCredentialStore`), never here.
    static let addressKey = "jarela.serverAddress"

    private(set) var connection: Connection = .unconfigured
    private(set) var client: JarelaClient?
    private(set) var agents: [Agent] = []
    private(set) var pendingActions: [PendingAction] = []
    private(set) var serverAddress = ""

    /// The web UI. It owns every screen and the notification and location policy; native only delivers
    /// (ADR-0154 amendment). One instance for the whole app, so the page and its state survive.
    @ObservationIgnored let shell = WebShell()

    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var tracker = PendingApprovalTracker()
    @ObservationIgnored private let notifier = LocalNotifier()
    @ObservationIgnored private let screenUnlock = ScreenUnlockCoordinator()
    @ObservationIgnored private var connecting = false

    init() {
        // A banner the page raised is handed back to the page, which focuses the agent itself.
        notifier.onOpenPage = { [weak self] tag in self?.shell.clickNotification(tag: tag) }
        shell.onNotify = { [weak self] note in self?.notifier.post(note) }
        shell.onNotificationClosed = { [weak self] tag in self?.notifier.remove(id: tag) }
        // The page sees iOS's real notification permission, and its own requestPermission() reaches the iOS prompt.
        shell.onPermissionRequest = { [weak self] id in
            Task { await self?.answerPermissionRequest(id) }
        }
        screenUnlock.reloadPage = { [weak self] in self?.shell.reload() }
        screenUnlock.isPageReady = { [weak self] in self?.shell.isReady ?? false }
    }

    private func answerPermissionRequest(_ id: Int) async {
        shell.answerPermission(id: id, state: await notifier.requestAuthorization())
    }

    // MARK: Connection

    /// Reads the address from iOS Settings and connects when it is new or the last attempt failed.
    /// Called at launch and every time the app becomes active, so returning from Settings retries.
    func syncAddress() async {
        await syncConnection()
        // The Face ID toggle lives in iOS Settings too, so it is reconciled on the same trigger.
        if connection == .connected { await screenUnlock.reconcile() }
    }

    func sceneBecameActive() { screenUnlock.sceneBecameActive() }
    func sceneBecameBackground() { screenUnlock.sceneBecameBackground() }

    private func syncConnection() async {
        // The user may have changed notification permission in iOS Settings while the app was in the background.
        shell.setPermission(await notifier.authorizationState())
        let typed = (UserDefaults.standard.string(forKey: Self.addressKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !typed.isEmpty else {
            disconnect()
            return
        }
        if connection == .connected, typed == serverAddress { return }
        await connect(to: typed)
    }

    func retry() async {
        connection = .unconfigured // force a fresh attempt even for the same address
        await syncAddress()
    }

    private func connect(to address: String) async {
        guard !connecting else { return }
        connecting = true
        defer { connecting = false }
        stopForeground()
        connection = .checking
        do {
            let url = try BaseURL.normalize(address)
            let client = JarelaClient.live(baseURL: url)
            _ = try await client.liveness()
            self.client = client
            serverAddress = url.absoluteString
            screenUnlock.connect(client: client, serverAddress: serverAddress)
            UserDefaults.standard.set(serverAddress, forKey: Self.addressKey) // show the normalised form in Settings
            connection = .connected
            shell.setPermission(await notifier.authorizationState()) // before the page loads: it starts with the truth
            shell.load(url)
            await refresh()
            shell.setPermission(await notifier.requestAuthorization()) // approval alerts need it; asks only once
            startForeground()
        } catch {
            client = nil
            screenUnlock.disconnect()
            shell.unload()
            connection = .failed((error as? JarelaError) ?? .transport(error.localizedDescription))
        }
    }

    private func disconnect() {
        stopForeground()
        screenUnlock.disconnect()
        client = nil
        shell.unload()
        serverAddress = ""
        connection = .unconfigured
    }

    /// Agent names for approval alerts. Best effort: while the server is locked the web UI shows its own lock screen.
    func refresh() async {
        guard let client else { return }
        agents = (try? await client.agents()) ?? agents
        await refreshApprovals(notify: false)
    }

    // MARK: Approvals
    // The bus has no approval-created event and the web UI raises no OS notification for approvals,
    // so this is the one native alert source: poll while in the foreground and diff (ADR-0154).

    func startForeground() {
        guard client != nil else { return }
        screenUnlock.startPolling()
        pollTask?.cancel() // never stack a second poller
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refreshApprovals(notify: true)
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    func stopForeground() {
        screenUnlock.stopPolling()
        pollTask?.cancel()
        pollTask = nil
    }

    private func refreshApprovals(notify: Bool) async {
        guard let client else { return }
        do {
            let current = try await client.pendingActions()
            let fresh = tracker.newlyPending(in: current)
            pendingActions = current
            if notify {
                let context = NotificationContext(agentNames: Dictionary(agents.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }))
                for action in fresh { notifier.post(NotificationPlanner.planApproval(action, context: context)) }
            }
        } catch {
            // Best effort: locked, offline or an older server. The web UI shows its own approvals banner.
        }
    }
}
