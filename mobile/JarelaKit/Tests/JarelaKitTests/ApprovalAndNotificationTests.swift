import Foundation
import Testing
@testable import JarelaKit

@Suite("Approval policy")
struct ApprovalPolicyTests {
    @Test func titlesAreReadableAndUnknownKindsFallBack() {
        #expect(ApprovalPolicy.title(forKind: "update_agent") == "Change an agent")
        #expect(ApprovalPolicy.title(forKind: "execute_skill") == "Run a skill")
        #expect(ApprovalPolicy.title(forKind: "brand_new_kind") == "Brand new kind")
    }
}

@Suite("Pending approval tracker")
struct PendingTrackerTests {
    private func action(_ id: String) -> PendingAction { PendingAction(id: id, agentID: "assistant", kind: "update_agent") }

    @Test func theFirstLoadSeedsSilently() {
        var tracker = PendingApprovalTracker()
        #expect(tracker.newlyPending(in: [action("a"), action("b")]).isEmpty)
    }

    @Test func laterLoadsReportOnlyUnseenActions() {
        var tracker = PendingApprovalTracker()
        _ = tracker.newlyPending(in: [action("a")])
        #expect(tracker.newlyPending(in: [action("a"), action("b")]).map(\.id) == ["b"])
        #expect(tracker.newlyPending(in: [action("a"), action("b")]).isEmpty)
    }

    @Test func aResolvedThenReappearingIdIsNewAgain() {
        var tracker = PendingApprovalTracker()
        _ = tracker.newlyPending(in: [action("a")])
        _ = tracker.newlyPending(in: [])
        #expect(tracker.newlyPending(in: [action("a")]).map(\.id) == ["a"])
    }
}

@Suite("Approval alerts")
struct NotificationPlannerTests {
    private let context = NotificationContext(agentNames: ["assistant": "Assistant", "researcher": "Researcher"])

    @Test func aNewApprovalNotifiesWithItsReason() {
        let action = PendingAction(id: "a1", agentID: "assistant", kind: "update_agent", reason: "Rename the agent.")
        let note = NotificationPlanner.planApproval(action, context: context)
        #expect(note.title == "Assistant needs your approval")
        #expect(note.body == "Change an agent: Rename the agent.")
        #expect(note.id == "approval-a1")
        #expect(note.pageTag == nil)
    }

    @Test func withoutAReasonTheBodyIsTheReadableKind() {
        let action = PendingAction(id: "a2", agentID: "researcher", kind: "install_mcp", reason: "   ")
        let note = NotificationPlanner.planApproval(action, context: context)
        #expect(note.title == "Researcher needs your approval")
        #expect(note.body == "Install an MCP server")
    }

    @Test func unknownAgentsAndLongReasonsAreHandled() {
        let long = String(repeating: "word ", count: 80)
        let action = PendingAction(id: "a3", agentID: "gone", kind: "write_skill", reason: long)
        let note = NotificationPlanner.planApproval(action, context: context)
        #expect(note.title == "Jarela needs your approval")
        #expect(note.body.count <= NotificationPlanner.bodyLimit)
        #expect(note.body.hasSuffix("…"))
    }

    // Banners show on the lock screen. The model never decodes a payload, so none can reach one.
    @Test func theBannerNeverMentionsAnythingButTheKindAndTheReason() {
        let action = PendingAction(id: "a4", agentID: "assistant", kind: "set_provider_key")
        let note = NotificationPlanner.planApproval(action, context: context)
        #expect(note.body == "Set a provider key")
    }
}
