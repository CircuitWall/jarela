import Foundation
import Testing
@testable import JarelaKit

private func apply(_ fixture: String, to state: inout ChatTurnState) throws {
    for event in Fixtures.sseEvents(fixture) { state.apply(try StreamChunk.decode(event.data)) }
}

@Suite("ChatTurnState")
struct ChatTurnStateTests {
    @Test func buildsTheAnswerAndToolTimelineFromARealTurn() throws {
        var state = ChatTurnState()
        try apply("run-normal.sse", to: &state)
        #expect(state.text == "Let me check. It is 4°C and cloudy.\nMultiline: line two.")
        #expect(state.thinking == "The user wants the weather. ")
        #expect(state.tools.count == 1)
        let tool = state.tools[0]
        #expect(tool.id == "toolu_01")
        #expect(tool.name == "web_search")
        #expect(tool.arguments == .object(["query": .string("weather Stockholm")]))
        #expect(tool.progress == ["Searching 3 sources"])
        #expect(tool.result == .object(["hits": .number(3), "top": .string("SMHI")]))
        #expect(tool.state == .finished)
        #expect(state.outcome == .done)
        #expect(state.isFinished)
    }

    @Test func aToolCallWithoutAResultIsStillRunning() {
        var state = ChatTurnState()
        state.apply(.toolCall(id: "a", name: "n", arguments: .object([:])))
        #expect(state.tools.first?.state == .running)
        #expect(!state.isFinished)
        #expect(state.outcome == nil)
    }

    @Test func resetTextDiscardsTheLiveTextOnly() {
        var state = ChatTurnState()
        state.apply(.textDelta("draft"))
        state.apply(.thinkingDelta("hmm"))
        state.apply(.resetText)
        state.apply(.textDelta("final"))
        #expect(state.text == "final")
        #expect(state.thinking == "hmm")
    }

    @Test func snapshotReplacesLiveBuffersWithoutFinishing() throws {
        var state = ChatTurnState()
        state.apply(.textDelta("stale partial that must not be duplicated"))
        state.apply(.toolCall(id: "old", name: "old_tool", arguments: .null))
        try apply("run-snapshot-live.sse", to: &state)
        // Snapshot text replaces the buffer, then " Still running." continues it.
        #expect(state.text == "Do not duplicate. Still running.")
        #expect(state.tools.map(\.id) == ["toolu_02"])
        #expect(state.tools.first?.state == .finished)
        #expect(state.recoveryNotice?.contains("replay cursor expired") == true)
        #expect(state.outcome == .done)
    }

    @Test func aSnapshotAloneDoesNotMarkTheTurnComplete() {
        var state = ChatTurnState()
        state.apply(.snapshot(StreamSnapshot(text: "x", toolEvents: [], message: "recovered")))
        #expect(!state.isFinished)
        #expect(state.recoveryNotice == "recovered")
    }

    @Test func completedSnapshotThenTheRecordedTerminalError() throws {
        var state = ChatTurnState()
        try apply("run-snapshot-completed-error.sse", to: &state)
        #expect(state.text == "Earlier text. Later text.")
        #expect(state.tools.map(\.id) == ["toolu_03"])
        #expect(state.outcome == .failed(StreamErrorInfo(message: "Run timed out.", code: "run_idle_timeout")))
    }

    @Test func theFirstTerminalWinsAndLaterChunksAreIgnored() throws {
        var state = ChatTurnState()
        try apply("run-real-no-model.sse", to: &state)
        guard case .failed(let error)? = state.outcome else { Issue.record("expected failure"); return }
        #expect(error.code == "no_model", "the second stream_error must not replace the first")
        state.apply(.textDelta("late"))
        #expect(state.text == "")
    }

    @Test func errorKeepsThePartialAnswerVisible() throws {
        var state = ChatTurnState()
        try apply("run-error.sse", to: &state)
        #expect(state.text == "Partial answer")
        guard case .failed(let error)? = state.outcome else { Issue.record("expected failure"); return }
        #expect(error.code == "auth_failed")
        #expect(error.credentialID == "cred-1")
    }

    @Test func statusUpdatesTheLabel() {
        var state = ChatTurnState()
        state.apply(.status(phase: "preparing", label: "Preparing context…"))
        #expect(state.statusLabel == "Preparing context…")
    }
}
