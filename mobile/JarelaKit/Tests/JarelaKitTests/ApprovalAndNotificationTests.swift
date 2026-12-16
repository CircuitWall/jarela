import Foundation
import Testing
@testable import JarelaKit

@Suite("Approval policy")
struct ApprovalPolicyTests {
    // The server's approve/deny routes call localExecutionGuard for exactly these kinds (loopback only, never via Tailscale).
    @Test(arguments: ["execute_skill", "execute_workflow", "authoring_operation"])
    func executionKindsAreHostOnly(kind: String) {
        guard case .hostOnly = ApprovalPolicy.capability(forKind: kind) else {
            Issue.record("\(kind) must be host-only"); return
        }
    }

    @Test func choiceQuestionsCanOnlyBeDeniedFromThePhone() {
        guard case .denyOnly = ApprovalPolicy.capability(forKind: "ask_choice") else {
            Issue.record("ask_choice needs an answer the app cannot give yet"); return
        }
    }

    @Test(arguments: ["update_agent", "install_mcp", "write_skill", "set_provider_key", "something_new"])
    func everythingElseIsFullyActionable(kind: String) {
        #expect(ApprovalPolicy.capability(forKind: kind) == .full)
    }

    @Test func titlesAreReadableAndUnknownKindsFallBack() {
        #expect(ApprovalPolicy.title(forKind: "update_agent") == "Change an agent")
        #expect(ApprovalPolicy.title(forKind: "brand_new_kind") == "Brand new kind")
    }

    @Test func summaryPrefersTheReasonThenTheTruncatedPayload() throws {
        let actions = try JSONDecoder().decode([PendingAction].self, from: Fixtures.rest("pending-actions").body)
        let rename = try #require(actions.first { $0.kind == "update_agent" })
        #expect(ApprovalPolicy.summary(of: rename) == "Rename the agent.")
        let choice = try #require(actions.first { $0.kind == "ask_choice" })
        #expect(ApprovalPolicy.summary(of: choice).hasPrefix(#"{"options""#))
        #expect(ApprovalPolicy.summary(of: choice).count <= 140)
    }

    @Test func sensitivePayloadsAreNeverSummarised() {
        // set_provider_key payloads can carry the key itself (ADR-0010 approval-time secrets).
        let action = PendingAction(
            id: "k", agentID: "assistant", kind: "set_provider_key",
            payload: .object(["provider": .string("anthropic"), "api_key": .string("sk-ant-secret")])
        )
        #expect(!ApprovalPolicy.summary(of: action).contains("sk-ant-secret"))
        let noted = PendingAction(id: "k", agentID: "a", kind: "set_provider_key", reason: "Needed for research.")
        #expect(ApprovalPolicy.summary(of: noted) == "Needed for research.")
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

@Suite("Local notification planning")
struct NotificationPlannerTests {
    private let context = NotificationContext(
        agentNames: ["assistant": "Assistant", "researcher": "Researcher"], visibleThreadID: nil
    )

    private func events() throws -> [AppEvent] { try Fixtures.sseEvents("events.sse").map { try AppEvent.decode($0.data) } }

    @Test func aFinishedReplyNotifiesWithTheAgentNameAndPreview() throws {
        let note = try #require(NotificationPlanner.plan(for: try events()[0], context: context))
        #expect(note.title == "Assistant replied")
        #expect(note.body == "It is 4°C and cloudy.")
        #expect(note.threadID == "t-1")
        #expect(note.id == "run_completed-1700000000001")
    }

    @Test func aReplyInTheOpenConversationStaysQuiet() throws {
        var open = context
        open.visibleThreadID = "t-1"
        #expect(NotificationPlanner.plan(for: try events()[0], context: open) == nil)
    }

    @Test func aFailedRunSaysSoEvenWithoutAPreview() throws {
        let note = try #require(NotificationPlanner.plan(for: try events()[1], context: context))
        #expect(note.title == "Researcher: run failed")
        #expect(!note.body.isEmpty)
    }

    @Test func runCompletedWithoutAThreadIsAnApprovalEchoAndIsIgnored() {
        // POST /pending-actions/{id}/approve publishes run_completed with thread_id "".
        let echo = AppEvent.runCompleted(RunCompleted(threadID: "", agentID: "assistant", status: .done, preview: "✅ Approved & applied: update_agent", ts: 9))
        #expect(NotificationPlanner.plan(for: echo, context: context) == nil)
    }

    @Test func scheduledTasksNotifyUnlessSilent() throws {
        let note = try #require(NotificationPlanner.plan(for: try events()[2], context: context))
        #expect(note.title == "Assistant: task finished")
        #expect(note.body == "Digest ready")
        guard case .taskCompleted(var task) = try events()[2] else { return }
        task.silent = true
        #expect(NotificationPlanner.plan(for: .taskCompleted(task), context: context) == nil)
        task.silent = false
        task.status = "cancelled"
        #expect(NotificationPlanner.plan(for: .taskCompleted(task), context: context) == nil)
        task.status = "error"
        task.error = "boom"
        let failed = try #require(NotificationPlanner.plan(for: .taskCompleted(task), context: context))
        #expect(failed.title == "Assistant: task failed")
        #expect(failed.body == "boom")
    }

    @Test func bridgeMessagesUseTheSenderName() throws {
        let note = try #require(NotificationPlanner.plan(for: try events()[3], context: context))
        #expect(note.title == "Anna")
        #expect(note.body == "On my way")
    }

    @Test func onlyBrokenIntegrationsRaiseAHealthAlert() throws {
        let note = try #require(NotificationPlanner.plan(for: try events()[5], context: context))
        #expect(note.title == "Needs attention: Atlassian (Jira + Confluence)")
        #expect(note.body == "token expired")
        let recovered = AppEvent.healthAlert(HealthAlert(probe: "p", label: "L", status: "recovered", error: nil, ts: 1))
        #expect(NotificationPlanner.plan(for: recovered, context: context) == nil)
    }

    @Test func quietEventTypesProduceNothing() throws {
        #expect(NotificationPlanner.plan(for: try events()[4], context: context) == nil)
        #expect(NotificationPlanner.plan(for: .activityUpdate(activeRuns: 2), context: context) == nil)
    }

    @Test func unknownAgentsAndLongPreviewsAreHandled() {
        let long = String(repeating: "word ", count: 80)
        let event = AppEvent.runCompleted(RunCompleted(threadID: "t", agentID: "gone", status: .done, preview: long, ts: 3))
        let note = NotificationPlanner.plan(for: event, context: context)
        #expect(note?.title == "Jarela replied")
        #expect((note?.body.count ?? 0) <= 140)
    }

    @Test func aNewApprovalNotifiesWithItsReason() throws {
        let action = PendingAction(id: "a1", agentID: "assistant", kind: "update_agent", reason: "Rename the agent.")
        let note = NotificationPlanner.planApproval(action, context: context)
        #expect(note.title == "Assistant needs your approval")
        #expect(note.body == "Change an agent: Rename the agent.")
        #expect(note.id == "approval-a1")
        #expect(note.threadID == nil)
    }
}
