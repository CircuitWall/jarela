import Foundation
import JarelaKit
import Observation

/// App-wide state: the server address, the agent list, approvals, and the foreground notification feed.
@MainActor
@Observable
final class AppModel {
    enum Connection: Equatable {
        case unconfigured
        case checking
        case connected
        case failed(JarelaError)
    }

    // Plain UserDefaults: free-account safe (no App Groups, no keychain sharing). The app stores no secrets;
    // access is decided by the Tailscale identity the host sees, and PINs are typed each time, never saved.
    private static let addressKey = "jarela.serverAddress"
    private static let lastEventKey = "jarela.lastEventTs"

    private(set) var connection: Connection = .unconfigured
    private(set) var client: JarelaClient?
    private(set) var agents: [Agent] = []
    private(set) var threadsByAgent: [String: ThreadSummary] = [:]
    private(set) var pendingActions: [PendingAction] = []
    private(set) var lock: LockKind?
    var serverAddress: String

    /// Set while a conversation is on screen, so its own events stay quiet.
    var visibleThreadID: String?
    /// Set by a notification tap; the agent list navigates to it.
    var openAgentID: String?

    @ObservationIgnored private var eventsTask: Task<Void, Never>?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var tracker = PendingApprovalTracker()
    @ObservationIgnored private let notifier = LocalNotifier()

    init() {
        serverAddress = UserDefaults.standard.string(forKey: Self.addressKey) ?? ""
        notifier.onOpen = { [weak self] threadID in self?.open(threadID: threadID) }
    }

    // MARK: Lifecycle

    func bootstrap() async {
        guard !serverAddress.isEmpty else { return }
        await connect(to: serverAddress)
    }

    /// Validates the address, checks the server answers, then loads the lists.
    func connect(to address: String) async {
        stopForeground() // never leave tasks running against the previous address
        connection = .checking
        do {
            let url = try BaseURL.normalize(address)
            let client = JarelaClient.live(baseURL: url)
            _ = try await client.liveness()
            self.client = client
            serverAddress = url.absoluteString
            UserDefaults.standard.set(serverAddress, forKey: Self.addressKey)
            connection = .connected
            await refresh()
            await notifier.requestAuthorization()
            startForeground()
        } catch {
            client = nil
            connection = .failed((error as? JarelaError) ?? .transport(error.localizedDescription))
        }
    }

    func refresh() async {
        guard let client else { return }
        do {
            async let agents = client.agents()
            async let threads = client.threads(limit: 200)
            self.agents = try await agents
            threadsByAgent = Dictionary(try await threads.map { ($0.agentID, $0) }, uniquingKeysWith: { first, _ in first })
            lock = nil
        } catch JarelaError.locked(let kind) {
            lock = kind
        } catch {
            connection = .failed((error as? JarelaError) ?? .transport(error.localizedDescription))
        }
        await refreshApprovals(notify: false)
    }

    func unlock(pin: String) async throws {
        guard let client, let lock else { return }
        switch lock {
        case .masterKey: try await client.unlock(pin: pin)
        case .screen: try await client.verifyPin(pin)
        }
        self.lock = nil
        await refresh()
        startForeground() // the feed ends on a 423 and must be restarted after unlocking
    }

    // MARK: Foreground feed

    func startForeground() {
        guard let client, eventsTask == nil else { return }
        pollTask?.cancel() // eventsFailed() clears only eventsTask; do not stack a second poller
        let defaults = UserDefaults.standard
        // First run: start from "now" so the host's recent history does not become a burst of banners.
        let stored = defaults.object(forKey: Self.lastEventKey) as? Int64
        let since = stored ?? Int64(Date().timeIntervalSince1970 * 1000)

        eventsTask = Task { [weak self] in
            do {
                for try await event in client.eventStream(since: since) {
                    guard let self else { return }
                    self.handle(event)
                    if let ts = event.ts { UserDefaults.standard.set(ts, forKey: Self.lastEventKey) }
                }
            } catch {
                self?.eventsFailed(error)
            }
        }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refreshApprovals(notify: true)
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    func stopForeground() {
        eventsTask?.cancel()
        pollTask?.cancel()
        eventsTask = nil
        pollTask = nil
    }

    private func eventsFailed(_ error: Error) {
        eventsTask = nil
        if case JarelaError.locked(let kind) = error { lock = kind }
        else if let error = error as? JarelaError { connection = .failed(error) }
    }

    private func handle(_ event: AppEvent) {
        if case .runCompleted = event { Task { await refreshThreads() } }
        if let note = NotificationPlanner.plan(for: event, context: notificationContext) {
            notifier.post(note)
        }
    }

    private var notificationContext: NotificationContext {
        NotificationContext(
            agentNames: Dictionary(agents.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }),
            visibleThreadID: visibleThreadID
        )
    }

    private func refreshThreads() async {
        guard let client, let threads = try? await client.threads(limit: 200) else { return }
        threadsByAgent = Dictionary(threads.map { ($0.agentID, $0) }, uniquingKeysWith: { first, _ in first })
    }

    // MARK: Approvals

    func refreshApprovals(notify: Bool) async {
        guard let client else { return }
        do {
            let current = try await client.pendingActions()
            let fresh = tracker.newlyPending(in: current)
            pendingActions = current
            if notify {
                for action in fresh { notifier.post(NotificationPlanner.planApproval(action, context: notificationContext)) }
            }
        } catch JarelaError.locked(let kind) {
            lock = kind
        } catch {
            // Polling is best effort; the list keeps its last known contents.
        }
    }

    func approve(_ action: PendingAction) async throws {
        guard let client else { return }
        try await client.approve(action.id)
        await refreshApprovals(notify: false)
    }

    func deny(_ action: PendingAction) async throws {
        guard let client else { return }
        try await client.deny(action.id)
        await refreshApprovals(notify: false)
    }

    // MARK: Navigation

    func agentName(_ id: String) -> String {
        agents.first { $0.id == id }?.name ?? "Agent"
    }

    private func open(threadID: String) {
        if let agentID = threadsByAgent.first(where: { $0.value.threadID == threadID })?.key { openAgentID = agentID }
    }
}
