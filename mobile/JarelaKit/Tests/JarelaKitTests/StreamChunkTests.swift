import Foundation
import Testing
@testable import JarelaKit

private func chunks(_ fixture: String) throws -> [StreamChunk] {
    try Fixtures.sseEvents(fixture).map { try StreamChunk.decode($0.data) }
}

@Suite("StreamChunk decodes the real run stream")
struct StreamChunkTests {
    @Test func aFullTurnFromTheRealHandler() throws {
        let decoded = try chunks("run-normal.sse")
        #expect(decoded.count == 8)
        #expect(decoded[0] == .status(phase: "thinking", label: "Thinking…"))
        #expect(decoded[1] == .thinkingDelta("The user wants the weather. "))
        #expect(decoded[2] == .textDelta("Let me check"))
        #expect(decoded[3] == .toolCall(
            id: "toolu_01", name: "web_search",
            arguments: .object(["query": .string("weather Stockholm")])
        ))
        #expect(decoded[4] == .toolProgress(id: "toolu_01", name: "web_search", text: "Searching 3 sources"))
        #expect(decoded[5] == .toolResult(
            id: "toolu_01", name: "web_search",
            result: .object(["hits": .number(3), "top": .string("SMHI")]),
            status: "success"
        ))
        #expect(decoded[6] == .textDelta(". It is 4°C and cloudy.\nMultiline: line two."))
        guard case .done(let done) = decoded[7] else { Issue.record("expected done, got \(decoded[7])"); return }
        #expect(done.messageID == "llm-thread-1700000000000")
        #expect(done.usage?.inputTokens == 1204)
        #expect(done.usage?.outputTokens == 87)
        #expect(done.provider == "anthropic")
        #expect(done.modelID == "claude-sonnet")
    }

    @Test func terminalDoneWithoutPayloadIsStillDone() throws {
        let decoded = try chunks("run-none.sse")
        #expect(decoded == [.done(DoneInfo())])
    }

    @Test func errorCarriesCodeCredentialAndProvider() throws {
        let decoded = try chunks("run-error.sse")
        #expect(decoded[0] == .textDelta("Partial answer"))
        #expect(decoded[1] == .error(StreamErrorInfo(
            message: "The provider rejected the API key.", code: "auth_failed",
            credentialID: "cred-1", provider: "anthropic"
        )))
        #expect(decoded[2] == .done(DoneInfo()))
    }

    @Test func snapshotCarriesFullTextAndToolEvents() throws {
        let decoded = try chunks("run-snapshot-live.sse")
        guard case .snapshot(let snapshot) = decoded[0] else { Issue.record("expected snapshot"); return }
        #expect(snapshot.text == "Do not duplicate.")
        #expect(snapshot.message.contains("replay cursor expired"))
        #expect(snapshot.toolEvents == [
            .toolCall(id: "toolu_02", name: "file_read", arguments: .object(["path": .string("/tmp/a")])),
            .toolResult(id: "toolu_02", name: "file_read", result: .string("contents"), status: "success"),
        ])
        #expect(decoded[1] == .textDelta(" Still running."))
    }

    @Test func aRealFailedRunEmitsTwoErrorsAndNoDone() throws {
        let decoded = try chunks("run-real-no-model.sse")
        #expect(decoded.filter { if case .error = $0 { true } else { false } }.count == 2)
        #expect(decoded.contains { if case .done = $0 { true } else { false } } == false)
        guard case .error(let first) = decoded[3] else { Issue.record("expected error"); return }
        #expect(first.code == "no_model")
    }

    @Test func resetTextAndUnknownTypesDecodeWithoutThrowing() throws {
        #expect(try StreamChunk.decode(#"{"type":"reset_text"}"#) == .resetText)
        #expect(try StreamChunk.decode(#"{"type":"something_new","x":1}"#) == .unknown(type: "something_new"))
        #expect(try StreamChunk.decode(#"{"x":1}"#) == .unknown(type: ""))
    }

    @Test func malformedDataThrows() {
        #expect(throws: (any Error).self) { try StreamChunk.decode("not json") }
    }

    @Test func onlyDoneAndErrorAreTerminal() throws {
        #expect(StreamChunk.done(DoneInfo()).isTerminal)
        #expect(StreamChunk.error(StreamErrorInfo(message: "m", code: "c")).isTerminal)
        #expect(!StreamChunk.textDelta("x").isTerminal)
        #expect(!StreamChunk.resetText.isTerminal)
    }
}

@Suite("AppEvent decodes the real events stream")
struct AppEventTests {
    private func events(_ fixture: String) throws -> [AppEvent] {
        try Fixtures.sseEvents(fixture).map { try AppEvent.decode($0.data) }
    }

    @Test func everyNotificationTypeFromTheBus() throws {
        let decoded = try events("events.sse")
        #expect(decoded.count == 7)
        #expect(decoded[0] == .runCompleted(RunCompleted(
            threadID: "t-1", agentID: "assistant", status: .done, preview: "It is 4°C and cloudy.", ts: 1_700_000_000_001
        )))
        #expect(decoded[1] == .runCompleted(RunCompleted(
            threadID: "t-2", agentID: "researcher", status: .error, preview: "", ts: 1_700_000_000_002
        )))
        #expect(decoded[2] == .taskCompleted(TaskCompleted(
            taskID: "task-1", agentID: "assistant", prompt: "Daily digest", threadID: "t-1",
            status: "done", preview: "Digest ready", error: nil, silent: false, ts: 1_700_000_000_003
        )))
        #expect(decoded[3] == .bridgeMessageReceived(BridgeMessage(
            threadID: "t-1", agentID: "assistant", pushName: "Anna", isGroup: false, preview: "On my way", ts: 1_700_000_000_004
        )))
        #expect(decoded[4] == .other(type: "thread_message_added", ts: 1_700_000_000_005))
        #expect(decoded[5] == .healthAlert(HealthAlert(
            probe: "atlassian", label: "Atlassian (Jira + Confluence)", status: "auth_failed",
            error: "token expired", ts: 1_700_000_000_006
        )))
        #expect(decoded[6] == .activityUpdate(activeRuns: 0))
    }

    @Test func timestampsDriveTheResumeCursorButActivityUpdatesDoNot() throws {
        let decoded = try events("events.sse")
        #expect(decoded.compactMap(\.ts).max() == 1_700_000_000_006)
        #expect(decoded.last?.ts == nil)
    }

    @Test func resumedStreamCarriesOnlyNewerEvents() throws {
        let decoded = try events("events-since-4.sse")
        #expect(decoded.compactMap(\.ts) == [1_700_000_000_005, 1_700_000_000_006])
    }
}
