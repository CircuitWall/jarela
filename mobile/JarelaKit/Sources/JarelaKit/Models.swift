import Foundation

// Wire models. Each decodes only the fields the shell uses and ignores the rest, so additive server changes
// do not break the app, and nothing the shell has no use for (an approval's payload can carry a secret) is
// ever decoded. Field names and shapes come from the captured responses in Tests/JarelaKitTests/Fixtures.

public struct Agent: Equatable, Hashable, Sendable, Identifiable, Decodable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// An approval request waiting for a decision. Only what an alert needs: the web UI shows the rest.
public struct PendingAction: Equatable, Sendable, Identifiable, Decodable {
    public let id: String
    public let agentID: String
    public let kind: String
    public let reason: String?

    enum CodingKeys: String, CodingKey {
        case id, kind, reason
        case agentID = "agent_id"
    }

    public init(id: String, agentID: String, kind: String, reason: String? = nil) {
        self.id = id
        self.agentID = agentID
        self.kind = kind
        self.reason = reason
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
