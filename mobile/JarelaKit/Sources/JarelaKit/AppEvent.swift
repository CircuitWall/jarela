import Foundation

public struct RunCompleted: Equatable, Sendable {
    public enum Status: String, Equatable, Sendable { case done, error }
    public var threadID: String
    public var agentID: String?
    public var status: Status
    public var preview: String
    public var ts: Int64

    public init(threadID: String, agentID: String?, status: Status, preview: String, ts: Int64) {
        self.threadID = threadID
        self.agentID = agentID
        self.status = status
        self.preview = preview
        self.ts = ts
    }
}

public struct TaskCompleted: Equatable, Sendable {
    public var taskID: String
    public var agentID: String
    public var prompt: String
    public var threadID: String
    public var status: String
    public var preview: String
    public var error: String?
    public var silent: Bool
    public var ts: Int64

    public init(
        taskID: String, agentID: String, prompt: String, threadID: String, status: String,
        preview: String, error: String?, silent: Bool, ts: Int64
    ) {
        self.taskID = taskID
        self.agentID = agentID
        self.prompt = prompt
        self.threadID = threadID
        self.status = status
        self.preview = preview
        self.error = error
        self.silent = silent
        self.ts = ts
    }
}

public struct BridgeMessage: Equatable, Sendable {
    public var threadID: String
    public var agentID: String
    public var pushName: String?
    public var isGroup: Bool
    public var preview: String
    public var ts: Int64

    public init(threadID: String, agentID: String, pushName: String?, isGroup: Bool, preview: String, ts: Int64) {
        self.threadID = threadID
        self.agentID = agentID
        self.pushName = pushName
        self.isGroup = isGroup
        self.preview = preview
        self.ts = ts
    }
}

public struct HealthAlert: Equatable, Sendable {
    public var probe: String
    public var label: String
    public var status: String
    public var error: String?
    public var ts: Int64

    public init(probe: String, label: String, status: String, error: String?, ts: Int64) {
        self.probe = probe
        self.label = label
        self.status = status
        self.error = error
        self.ts = ts
    }
}

/// One frame of `GET /api/v1/events` (`lib/notifications/bus.ts`).
public enum AppEvent: Equatable, Sendable {
    case runCompleted(RunCompleted)
    case taskCompleted(TaskCompleted)
    case bridgeMessageReceived(BridgeMessage)
    case healthAlert(HealthAlert)
    case activityUpdate(activeRuns: Int)
    /// A notification type the client does not render (bridge_status, thread_message_added, ...).
    case other(type: String, ts: Int64?)

    /// The bus timestamp used as the `?since=` resume cursor. Transient
    /// `activity_update` frames carry none and never advance it.
    public var ts: Int64? {
        switch self {
        case .runCompleted(let e): e.ts
        case .taskCompleted(let e): e.ts
        case .bridgeMessageReceived(let e): e.ts
        case .healthAlert(let e): e.ts
        case .activityUpdate: nil
        case .other(_, let ts): ts
        }
    }

    public static func decode(_ json: String) throws -> AppEvent {
        let raw: Raw
        do {
            raw = try JSONDecoder().decode(Raw.self, from: Data(json.utf8))
        } catch {
            throw JarelaError.decoding("event frame: \(error.localizedDescription)")
        }
        let ts = raw.ts ?? 0
        switch raw.type ?? "" {
        case "run_completed":
            return .runCompleted(RunCompleted(
                threadID: raw.threadID ?? "", agentID: raw.agentID,
                status: raw.status == "done" ? .done : .error, preview: raw.preview ?? "", ts: ts
            ))
        case "task_completed":
            return .taskCompleted(TaskCompleted(
                taskID: raw.taskID ?? "", agentID: raw.agentID ?? "", prompt: raw.prompt ?? "",
                threadID: raw.threadID ?? "", status: raw.status ?? "", preview: raw.preview ?? "",
                error: raw.error, silent: raw.silent ?? false, ts: ts
            ))
        case "bridge_message_received":
            return .bridgeMessageReceived(BridgeMessage(
                threadID: raw.threadID ?? "", agentID: raw.agentID ?? "", pushName: raw.pushName,
                isGroup: raw.isGroup ?? false, preview: raw.preview ?? "", ts: ts
            ))
        case "health_alert":
            return .healthAlert(HealthAlert(
                probe: raw.probe ?? "", label: raw.label ?? "", status: raw.status ?? "", error: raw.error, ts: ts
            ))
        case "activity_update":
            return .activityUpdate(activeRuns: raw.activeRuns ?? 0)
        case let other:
            return .other(type: other, ts: raw.ts)
        }
    }

    private struct Raw: Decodable {
        var type: String?
        var ts: Int64?
        var threadID: String?
        var agentID: String?
        var status: String?
        var preview: String?
        var taskID: String?
        var prompt: String?
        var error: String?
        var silent: Bool?
        var pushName: String?
        var isGroup: Bool?
        var probe: String?
        var label: String?
        var activeRuns: Int?

        enum CodingKeys: String, CodingKey {
            case type, ts, status, preview, prompt, error, silent, probe, label
            case threadID = "thread_id"
            case agentID = "agent_id"
            case taskID = "task_id"
            case pushName = "push_name"
            case isGroup = "is_group"
            case activeRuns = "active_runs"
        }
    }
}
