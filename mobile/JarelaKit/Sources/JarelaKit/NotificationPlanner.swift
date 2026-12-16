import Foundation

public struct LocalNotification: Equatable, Sendable {
    public var id: String
    public var title: String
    public var body: String
    /// The conversation to open when the notification is tapped.
    public var threadID: String?

    public init(id: String, title: String, body: String, threadID: String? = nil) {
        self.id = id
        self.title = title
        self.body = body
        self.threadID = threadID
    }
}

public struct NotificationContext: Sendable {
    public var agentNames: [String: String]
    /// The conversation on screen; events for it stay quiet.
    public var visibleThreadID: String?

    public init(agentNames: [String: String], visibleThreadID: String? = nil) {
        self.agentNames = agentNames
        self.visibleThreadID = visibleThreadID
    }

    func name(for agentID: String?) -> String {
        agentID.flatMap { agentNames[$0] } ?? "Jarela"
    }
}

/// Decides which `/events` frames become local notifications. Pure, so the rules are testable.
public enum NotificationPlanner {
    static let bodyLimit = 140

    public static func plan(for event: AppEvent, context: NotificationContext) -> LocalNotification? {
        switch event {
        case .runCompleted(let e):
            // approve/deny publish run_completed with an empty thread id; that is an echo, not a reply.
            guard !e.threadID.isEmpty, e.threadID != context.visibleThreadID else { return nil }
            let name = context.name(for: e.agentID)
            switch e.status {
            case .done:
                return note("run_completed", e.ts, "\(name) replied", e.preview, fallback: "Open the conversation to read it.", e.threadID)
            case .error:
                return note("run_completed", e.ts, "\(name): run failed", e.preview, fallback: "The run did not finish.", e.threadID)
            }
        case .taskCompleted(let e):
            guard !e.silent, e.threadID != context.visibleThreadID else { return nil }
            let name = context.name(for: e.agentID)
            switch e.status {
            case "done":
                return note("task_completed", e.ts, "\(name): task finished", e.preview, fallback: e.prompt, e.threadID)
            case "error":
                return note("task_completed", e.ts, "\(name): task failed", e.error ?? e.preview, fallback: "The task did not finish.", e.threadID)
            default:
                return nil
            }
        case .bridgeMessageReceived(let e):
            guard e.threadID != context.visibleThreadID else { return nil }
            return note("bridge_message_received", e.ts, e.pushName ?? "New message", e.preview, fallback: "", e.threadID)
        case .healthAlert(let e):
            guard e.status == "auth_failed" || e.status == "error" else { return nil }
            return note("health_alert", e.ts, "Needs attention: \(e.label)", e.error ?? "", fallback: "Check the integration in Jarela.", nil)
        case .activityUpdate, .other:
            return nil
        }
    }

    /// The banner for an approval that appeared while the app was open. The payload is never included:
    /// it can hold secrets, and notifications show on the lock screen.
    public static func planApproval(_ action: PendingAction, context: NotificationContext) -> LocalNotification {
        let title = ApprovalPolicy.title(forKind: action.kind)
        let reason = action.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return LocalNotification(
            id: "approval-\(action.id)",
            title: "\(context.name(for: action.agentID)) needs your approval",
            body: truncate(reason.isEmpty ? title : "\(title): \(reason)")
        )
    }

    private static func note(
        _ type: String, _ ts: Int64, _ title: String, _ body: String, fallback: String, _ threadID: String?
    ) -> LocalNotification {
        let text = truncate(body)
        return LocalNotification(id: "\(type)-\(ts)", title: title, body: text.isEmpty ? truncate(fallback) : text, threadID: threadID)
    }

    static func truncate(_ text: String) -> String {
        let collapsed = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard collapsed.count > bodyLimit else { return collapsed }
        return String(collapsed.prefix(bodyLimit - 1)) + "…"
    }
}
