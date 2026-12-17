import Foundation

public struct LocalNotification: Equatable, Sendable {
    public var id: String
    public var title: String
    public var body: String
    /// Set when the web page raised this notification: a tap is handed back to the page under this tag.
    public var pageTag: String?

    public init(id: String, title: String, body: String, pageTag: String? = nil) {
        self.id = id
        self.title = title
        self.body = body
        self.pageTag = pageTag
    }
}

public struct NotificationContext: Sendable {
    public var agentNames: [String: String]

    public init(agentNames: [String: String]) {
        self.agentNames = agentNames
    }

    func name(for agentID: String?) -> String {
        agentID.flatMap { agentNames[$0] } ?? "Jarela"
    }
}

/// The one alert the shell raises itself: a new approval request. The web UI raises every other notification,
/// through the shimmed `Notification` (ADR-0154 amendment), so the shell has no event feed of its own.
public enum NotificationPlanner {
    static let bodyLimit = 140

    /// The banner for an approval that appeared while the app was open. Only `kind` and the agent's stated
    /// reason are shown: the model does not even decode the payload, which can hold secrets, and notifications
    /// show on the lock screen.
    public static func planApproval(_ action: PendingAction, context: NotificationContext) -> LocalNotification {
        let title = ApprovalPolicy.title(forKind: action.kind)
        let reason = action.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return LocalNotification(
            id: "approval-\(action.id)",
            title: "\(context.name(for: action.agentID)) needs your approval",
            body: truncate(reason.isEmpty ? title : "\(title): \(reason)")
        )
    }

    static func truncate(_ text: String) -> String {
        let collapsed = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard collapsed.count > bodyLimit else { return collapsed }
        return String(collapsed.prefix(bodyLimit - 1)) + "…"
    }
}
