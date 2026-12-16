import Foundation
import Testing
@testable import JarelaKit

private func decode<T: Decodable>(_ type: T.Type, fixture: String) throws -> T {
    try JSONDecoder().decode(type, from: Fixtures.rest(fixture).body)
}

@Suite("Models decode the captured payloads")
struct ModelsTests {
    @Test func agents() throws {
        let agents = try decode([Agent].self, fixture: "agents-list")
        #expect(agents.map(\.id) == ["assistant", "researcher"])
        #expect(agents[0].name == "Assistant")
        #expect(agents[0].icon == "🤖")
        #expect(agents[0].isDefault)
        #expect(agents[1].icon == nil)
        #expect(!agents[1].isDefault)
    }

    @Test func threadList() throws {
        let threads = try decode([ThreadSummary].self, fixture: "threads-list")
        #expect(threads.count == 2)
        #expect(threads[0].agentID == "researcher")
        #expect(threads[1].agentID == "assistant")
        #expect(threads[1].messageCount == 0)
        #expect(threads[1].title == nil)
        #expect(threads[1].updatedAt != nil)
    }

    @Test func createdThreadIsAThreadSummary() throws {
        let thread = try decode(ThreadSummary.self, fixture: "thread-create")
        #expect(thread.agentID == "assistant")
        #expect(!thread.threadID.isEmpty)
    }

    @Test func threadDetailWithMessagesToolEventsAndFailures() throws {
        let detail = try decode(ThreadDetail.self, fixture: "thread-detail")
        #expect(detail.messages.map(\.role) == ["user", "assistant", "assistant"])
        #expect(detail.messages.map(\.seq) == [1, 2, 3])
        #expect(detail.messages[0].content == "What is the weather?")
        #expect(detail.activity?.busy == false)

        let withTools = detail.messages[1]
        #expect(withTools.toolEvents?.map(\.phase) == [.call, .result])
        #expect(withTools.toolEvents?.first?.name == "web_search")
        #expect(withTools.toolEvents?.first?.payload == .object(["query": .string("weather Stockholm")]))

        let failed = detail.messages[2]
        #expect(failed.transcriptStatus == .failed)
        #expect(failed.statusReason == "No model is configured for this agent.")
        #expect(failed.category == "run_error")
    }

    @Test func pendingActions() throws {
        let actions = try decode([PendingAction].self, fixture: "pending-actions")
        #expect(Set(actions.map(\.kind)) == ["ask_choice", "execute_skill", "update_agent"])
        let rename = try #require(actions.first { $0.kind == "update_agent" })
        #expect(rename.reason == "Rename the agent.")
        #expect(rename.status == "pending")
        #expect(rename.payload == .object([
            "agent_id": .string("assistant"),
            "changes": .object(["name": .string("Helper")]),
        ]))
    }

    @Test func deniedActionCarriesAStringResult() throws {
        let denied = try decode(PendingAction.self, fixture: "deny-ok")
        #expect(denied.status == "denied")
        #expect(denied.result == .string("user denied"))
        #expect(denied.decidedAt != nil)
    }

    @Test func securityState() throws {
        let state = try decode(SecurityState.self, fixture: "security-state")
        #expect(state.state == "unlocked")
        #expect(!state.pinEnabled)
        #expect(!state.screenLocked)
    }

    @Test func submitResult() throws {
        let result = try decode(SubmitResult.self, fixture: "submit-accepted")
        #expect(result.accepted)
        #expect(result.queuePosition == 0)
        #expect(!result.threadID.isEmpty)
    }

    @Test func liveness() throws {
        let health = try decode(Liveness.self, fixture: "liveness")
        #expect(health.status == "ok")
        #expect(health.activeRuns == 0)
    }

    @Test func jsonValueRoundTripsEveryKind() throws {
        let source = #"{"a":[1,2.5,"x",true,null,{"b":"c"}],"snake_key":1}"#
        let value = try JSONDecoder().decode(JSONValue.self, from: Data(source.utf8))
        #expect(value == .object([
            "a": .array([.number(1), .number(2.5), .string("x"), .bool(true), .null, .object(["b": .string("c")])]),
            "snake_key": .number(1),
        ]))
        let again = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
        #expect(again == value)
    }

    @Test func jsonValueSummaryIsCompactAndTruncated() {
        #expect(JSONValue.string("hi").summary(limit: 10) == "hi")
        #expect(JSONValue.object(["q": .string("weather")]).summary(limit: 40) == #"{"q":"weather"}"#)
        #expect(JSONValue.string(String(repeating: "x", count: 50)).summary(limit: 10) == "xxxxxxxxx…")
    }

    @Test func isoTimestampsWithMillisecondsParse() throws {
        let date = try #require(ISO8601Timestamp.parse("2026-12-15T12:06:19.005Z"))
        #expect(date.timeIntervalSince1970 == 1_797_336_379.005)
        #expect(ISO8601Timestamp.parse("2026-12-15T12:06:19Z") != nil)
        #expect(ISO8601Timestamp.parse("nope") == nil)
    }
}
