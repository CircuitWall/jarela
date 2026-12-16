import Foundation

public enum ApprovalCapability: Equatable, Sendable {
    /// Approve and deny both work from the phone.
    case full
    /// Deny works; approving needs an answer the app cannot collect yet.
    case denyOnly(reason: String)
    /// The server refuses both from any non-loopback caller (`localExecutionGuard`).
    case hostOnly(reason: String)
}

public enum ApprovalPolicy {
    /// Mirrors `app/api/v1/pending-actions/[id]/{approve,deny}/route.ts`: the three execution kinds are
    /// guarded by `localExecutionGuard`, which rejects every request carrying `Tailscale-User-Login`.
    public static func capability(forKind kind: String) -> ApprovalCapability {
        switch kind {
        case "execute_skill", "execute_workflow", "authoring_operation":
            .hostOnly(reason: "This runs code on the host, so it can only be approved on the host machine.")
        case "ask_choice":
            .denyOnly(reason: "This asks you to choose an option. Answer it in the Jarela web app.")
        default:
            .full
        }
    }

    private static let titles: [String: String] = [
        "install_mcp": "Install an MCP server",
        "toggle_mcp": "Turn an MCP server on or off",
        "update_agent_tools": "Change an agent's tools",
        "enable_tool_category": "Enable a tool category",
        "enable_dropin_tool": "Enable a custom tool",
        "allow_site": "Allow a website",
        "update_agent": "Change an agent",
        "start_oauth": "Connect an account",
        "set_provider_key": "Set a provider key",
        "enable_integration": "Enable an integration",
        "upsert_harness": "Change a harness",
        "write_skill": "Write a skill",
        "ask_choice": "Answer a question",
        "execute_skill": "Run a skill",
        "execute_workflow": "Run a workflow",
        "authoring_operation": "Continue an authoring step",
        "update_scheduled_task_prompt": "Change a scheduled task",
        "update_watcher_prompt": "Change a watcher",
    ]

    public static func title(forKind kind: String) -> String {
        if let known = titles[kind] { return known }
        let words = kind.replacingOccurrences(of: "_", with: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// Kinds whose payload may carry a secret; their payload is never shown on the phone.
    private static let sensitiveKinds: Set<String> = ["set_provider_key", "start_oauth"]

    /// What the list row shows: the agent's stated reason, else a short look at the payload.
    public static func summary(of action: PendingAction) -> String {
        if let reason = action.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty { return reason }
        if sensitiveKinds.contains(action.kind) { return "" }
        return action.payload.summary(limit: 140)
    }
}

/// Notices approvals that appeared since the last look. The server has no "approval created" event, so
/// the app polls `GET /pending-actions` and diffs. The first look only seeds the set: approvals that were
/// already waiting when the app opened are visible in the list and need no banner.
public struct PendingApprovalTracker: Sendable {
    private var known: Set<String> = []
    private var seeded = false

    public init() {}

    public mutating func newlyPending(in current: [PendingAction]) -> [PendingAction] {
        let ids = Set(current.map(\.id))
        defer {
            known = ids
            seeded = true
        }
        guard seeded else { return [] }
        return current.filter { !known.contains($0.id) }
    }
}
