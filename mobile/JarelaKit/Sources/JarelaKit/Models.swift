import Foundation

// Wire models. Each decodes only the fields the client uses and ignores the rest,
// so additive server changes do not break the app. Field names and shapes come
// from the captured responses in Tests/JarelaKitTests/Fixtures.

public struct Agent: Equatable, Hashable, Sendable, Identifiable, Decodable {
    public let id: String
    public let name: String
    public let icon: String?
    public let isDefault: Bool
    public let modelConfigName: String?

    enum CodingKeys: String, CodingKey {
        case id, name, icon
        case isDefault = "is_default"
        case modelConfigName = "model_config_name"
    }

    public init(id: String, name: String, icon: String? = nil, isDefault: Bool = false, modelConfigName: String? = nil) {
        self.id = id
        self.name = name
        self.icon = icon
        self.isDefault = isDefault
        self.modelConfigName = modelConfigName
    }
}

public struct ThreadSummary: Equatable, Sendable, Identifiable, Decodable {
    public let threadID: String
    public let agentID: String
    public let title: String?
    public let messageCount: Int
    public let createdAt: Date?
    public let updatedAt: Date?
    public var id: String { threadID }

    enum CodingKeys: String, CodingKey {
        case threadID = "thread_id"
        case agentID = "agent_id"
        case title
        case messageCount = "message_count"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadID = try c.decode(String.self, forKey: .threadID)
        agentID = try c.decode(String.self, forKey: .agentID)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount) ?? 0
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt).flatMap(ISO8601Timestamp.parse)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt).flatMap(ISO8601Timestamp.parse)
    }

    public init(threadID: String, agentID: String, title: String? = nil, messageCount: Int = 0, updatedAt: Date? = nil) {
        self.threadID = threadID
        self.agentID = agentID
        self.title = title
        self.messageCount = messageCount
        self.createdAt = nil
        self.updatedAt = updatedAt
    }
}

public enum TranscriptStatus: String, Equatable, Sendable, Decodable {
    case inProgress = "in_progress"
    case completed
    case interrupted
    case failed
    case other

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = TranscriptStatus(rawValue: raw) ?? .other
    }
}

public struct PersistedToolEvent: Equatable, Sendable, Decodable {
    public enum Phase: String, Equatable, Sendable, Decodable {
        case call, result
    }

    public let id: String
    public let phase: Phase
    public let name: String
    public let payload: JSONValue
}

public struct ChatMessage: Equatable, Sendable, Identifiable, Decodable {
    public let id: String
    public let seq: Int
    public let role: String
    public let content: String
    public let createdAt: Date?
    public let transcriptStatus: TranscriptStatus?
    public let statusReason: String?
    public let category: String?
    public let toolEvents: [PersistedToolEvent]?

    enum CodingKeys: String, CodingKey {
        case id, seq, role, content, category
        case createdAt = "created_at"
        case transcriptStatus = "transcript_status"
        case statusReason = "status_reason"
        case toolEvents = "tool_events"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        seq = try c.decode(Int.self, forKey: .seq)
        role = try c.decode(String.self, forKey: .role)
        content = try c.decode(String.self, forKey: .content)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt).flatMap(ISO8601Timestamp.parse)
        transcriptStatus = try c.decodeIfPresent(TranscriptStatus.self, forKey: .transcriptStatus)
        statusReason = try c.decodeIfPresent(String.self, forKey: .statusReason)
        category = try c.decodeIfPresent(String.self, forKey: .category)
        toolEvents = try? c.decodeIfPresent([PersistedToolEvent].self, forKey: .toolEvents)
    }

    public init(
        id: String, seq: Int, role: String, content: String, createdAt: Date? = nil,
        transcriptStatus: TranscriptStatus? = .completed, statusReason: String? = nil,
        category: String? = nil, toolEvents: [PersistedToolEvent]? = nil
    ) {
        self.id = id
        self.seq = seq
        self.role = role
        self.content = content
        self.createdAt = createdAt
        self.transcriptStatus = transcriptStatus
        self.statusReason = statusReason
        self.category = category
        self.toolEvents = toolEvents
    }
}

public struct ThreadActivity: Equatable, Sendable, Decodable {
    public let busy: Bool
    public let queueDepth: Int

    enum CodingKeys: String, CodingKey {
        case busy
        case queueDepth = "queue_depth"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        busy = try c.decodeIfPresent(Bool.self, forKey: .busy) ?? false
        queueDepth = try c.decodeIfPresent(Int.self, forKey: .queueDepth) ?? 0
    }

    public init(busy: Bool, queueDepth: Int = 0) {
        self.busy = busy
        self.queueDepth = queueDepth
    }
}

public struct ThreadDetail: Equatable, Sendable, Decodable {
    public let threadID: String
    public let agentID: String
    public let title: String?
    public let messageCount: Int
    public let messages: [ChatMessage]
    public let hasMore: Bool
    public let activity: ThreadActivity?

    enum CodingKeys: String, CodingKey {
        case threadID = "thread_id"
        case agentID = "agent_id"
        case title, messages, activity
        case messageCount = "message_count"
        case hasMore = "has_more"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadID = try c.decode(String.self, forKey: .threadID)
        agentID = try c.decode(String.self, forKey: .agentID)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount) ?? 0
        messages = try c.decodeIfPresent([ChatMessage].self, forKey: .messages) ?? []
        hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
        activity = try c.decodeIfPresent(ThreadActivity.self, forKey: .activity)
    }

    public init(
        threadID: String, agentID: String, title: String? = nil, messages: [ChatMessage] = [],
        hasMore: Bool = false, activity: ThreadActivity? = nil
    ) {
        self.threadID = threadID
        self.agentID = agentID
        self.title = title
        self.messageCount = messages.count
        self.messages = messages
        self.hasMore = hasMore
        self.activity = activity
    }
}

public struct PendingAction: Equatable, Sendable, Identifiable, Decodable {
    public let id: String
    public let agentID: String
    public let kind: String
    public let payload: JSONValue
    public let reason: String?
    public let status: String
    public let result: JSONValue?
    public let createdAt: Date?
    public let decidedAt: Date?

    enum CodingKeys: String, CodingKey {
        case id, kind, payload, reason, status, result
        case agentID = "agent_id"
        case createdAt = "created_at"
        case decidedAt = "decided_at"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        agentID = try c.decode(String.self, forKey: .agentID)
        kind = try c.decode(String.self, forKey: .kind)
        payload = try c.decodeIfPresent(JSONValue.self, forKey: .payload) ?? .null
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
        status = try c.decode(String.self, forKey: .status)
        result = try c.decodeIfPresent(JSONValue.self, forKey: .result)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt).flatMap(ISO8601Timestamp.parse)
        decidedAt = try c.decodeIfPresent(String.self, forKey: .decidedAt).flatMap(ISO8601Timestamp.parse)
    }

    public init(
        id: String, agentID: String, kind: String, payload: JSONValue = .null, reason: String? = nil,
        status: String = "pending", result: JSONValue? = nil
    ) {
        self.id = id
        self.agentID = agentID
        self.kind = kind
        self.payload = payload
        self.reason = reason
        self.status = status
        self.result = result
        self.createdAt = nil
        self.decidedAt = nil
    }
}

public struct SecurityState: Equatable, Sendable, Decodable {
    public let state: String
    public let source: String
    public let pinEnabled: Bool
    public let screenLocked: Bool
    public let idleTimeoutMs: Int

    enum CodingKeys: String, CodingKey {
        case state, source
        case pinEnabled = "pin_enabled"
        case screenLocked = "screen_locked"
        case idleTimeoutMs = "idle_timeout_ms"
    }
}

/// The `202` body of `POST /threads/{id}/run`.
public struct SubmitResult: Equatable, Sendable, Decodable {
    public let accepted: Bool
    public let threadID: String
    public let queuePosition: Int

    enum CodingKeys: String, CodingKey {
        case accepted
        case threadID = "thread_id"
        case queuePosition = "queue_position"
    }
}

public struct Liveness: Equatable, Sendable, Decodable {
    public let status: String
    public let activeRuns: Int

    enum CodingKeys: String, CodingKey {
        case status, activity
    }

    enum ActivityKeys: String, CodingKey {
        case activeRuns = "active_runs"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = try c.decode(String.self, forKey: .status)
        let activity = try? c.nestedContainer(keyedBy: ActivityKeys.self, forKey: .activity)
        activeRuns = (try? activity?.decode(Int.self, forKey: .activeRuns)) ?? 0
    }
}
