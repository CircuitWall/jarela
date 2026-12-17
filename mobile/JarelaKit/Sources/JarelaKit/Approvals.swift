import Foundation

public enum ApprovalPolicy {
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

    /// A readable name for an approval kind; an unknown kind becomes sentence case instead of a raw identifier.
    public static func title(forKind kind: String) -> String {
        if let known = titles[kind] { return known }
        let words = kind.replacingOccurrences(of: "_", with: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }
}

/// Notices approvals that appeared since the last look. The server has no "approval created" event, so
/// the app polls `GET /pending-actions` and diffs. The first look only seeds the set: approvals that were
/// already waiting when the app opened are visible in the web UI and need no banner.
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
