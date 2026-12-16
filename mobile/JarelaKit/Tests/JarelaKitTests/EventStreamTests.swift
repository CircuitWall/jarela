import Foundation
import Testing
@testable import JarelaKit

private let base = URL(string: "https://mac.tail1234.ts.net")!
private let runID = "11111111-1111-4111-8111-111111111111"

private func client(
    _ sse: MockSSETransport, sleeper: SleepRecorder = SleepRecorder(),
    policy: ReconnectPolicy = ReconnectPolicy(maxConsecutiveFailures: 3)
) -> JarelaClient {
    JarelaClient(
        baseURL: base, http: MockHTTPTransport { _ in .status(500, "{}") }, sse: sse,
        runReconnect: policy, eventsReconnect: policy, sleep: sleeper.sleep
    )
}

private func header(_ request: URLRequest, _ name: String) -> String? { request.value(forHTTPHeaderField: name) }

@Suite("Run stream: SSE over URLSession bytes with Last-Event-ID reconnect")
struct RunStreamTests {
    @Test func streamsAFullTurnAndStopsAtDone() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("run-normal.sse"))])
        let chunks = try await collect(client(sse).runStream(threadID: "thread-normal"))
        #expect(chunks.count == 8)
        #expect(chunks.last?.isTerminal == true)
        let request = try #require(sse.requests.first)
        #expect(request.url?.absoluteString == "https://mac.tail1234.ts.net/api/v1/threads/thread-normal/run")
        #expect(request.httpMethod == "GET")
        #expect(header(request, "Accept") == "text/event-stream")
        #expect(header(request, "Last-Event-ID") == nil)
    }

    @Test func filtersAreSentAsQueryParameters() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("run-filtered.sse"))])
        _ = try await collect(client(sse).runStream(threadID: "t", showTools: false, showThinking: false))
        let query = URLComponents(url: try #require(sse.requests.first?.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
        #expect(query.contains(URLQueryItem(name: "show_tools", value: "false")))
        #expect(query.contains(URLQueryItem(name: "show_thinking", value: "false")))
    }

    @Test func awaitContinuationIsSentWhenAsked() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("run-none.sse"))])
        _ = try await collect(client(sse).runStream(threadID: "t", awaitContinuation: true))
        #expect(sse.requests.first?.url?.query?.contains("await_continuation=true") == true)
    }

    @Test func aDroppedConnectionResumesFromTheLastEventIDWithoutDuplicates() async throws {
        // Connection 1 delivers events 1-4 then breaks; connection 2 is what the REAL server sent
        // for `Last-Event-ID: <run>:4` (run-resume-after-4.sse).
        let sse = MockSSETransport([
            .truncated("run-normal.sse", afterEvents: 4, ending: .fail(URLError(.networkConnectionLost))),
            .ok(Fixtures.data("run-resume-after-4.sse")),
        ])
        let sleeper = SleepRecorder()
        let chunks = try await collect(client(sse, sleeper: sleeper).runStream(threadID: "thread-normal"))

        var state = ChatTurnState()
        chunks.forEach { state.apply($0) }
        #expect(state.text == "Let me check. It is 4°C and cloudy.\nMultiline: line two.")
        #expect(state.tools.count == 1)
        #expect(state.outcome == .done)
        #expect(chunks.count == 8)

        #expect(sse.requests.count == 2)
        #expect(header(sse.requests[0], "Last-Event-ID") == nil)
        #expect(header(sse.requests[1], "Last-Event-ID") == "\(runID):4")
        #expect(sleeper.recorded == [.milliseconds(500)])
    }

    @Test func aCleanEndOfStreamWithoutATerminalFrameAlsoReconnects() async throws {
        let sse = MockSSETransport([
            .truncated("run-normal.sse", afterEvents: 4, ending: .eof),
            .ok(Fixtures.data("run-resume-after-4.sse")),
        ])
        let chunks = try await collect(client(sse).runStream(threadID: "t"))
        #expect(chunks.count == 8)
        #expect(header(sse.requests[1], "Last-Event-ID") == "\(runID):4")
    }

    @Test func anExpiredCursorIsRecoveredFromTheServersSnapshot() async throws {
        // After a long suspension the cursor no longer matches: the server answers with a
        // stream_snapshot (captured from the real handler) and the turn carries on.
        let sse = MockSSETransport([
            .truncated("run-normal.sse", afterEvents: 3, ending: .fail(URLError(.timedOut))),
            .ok(Fixtures.data("run-snapshot-live.sse")),
        ])
        let chunks = try await collect(client(sse).runStream(threadID: "t"))
        var state = ChatTurnState()
        chunks.forEach { state.apply($0) }
        #expect(header(sse.requests[1], "Last-Event-ID") == "\(runID):3")
        #expect(state.text == "Do not duplicate. Still running.")
        #expect(state.tools.map(\.id) == ["toolu_02"])
        #expect(state.recoveryNotice != nil)
        #expect(state.outcome == .done)
    }

    @Test func aStreamWithOnlyASnapshotAndTerminalErrorEndsCleanly() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("run-snapshot-completed-error.sse"))])
        let chunks = try await collect(client(sse).runStream(threadID: "t"))
        #expect(chunks.count == 2)
        #expect(chunks.last?.isTerminal == true)
        #expect(sse.requests.count == 1)
    }

    @Test func malformedFramesAreSkippedLikeTheWebClientDoes() async throws {
        let wire = "data: not json\n\nid: r:1\ndata: {\"type\":\"text_delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"done\"}\n\n"
        let sse = MockSSETransport([.ok(Data(wire.utf8))])
        let chunks = try await collect(client(sse).runStream(threadID: "t"))
        #expect(chunks == [.textDelta("ok"), .done(DoneInfo())])
    }

    @Test func notOnTheAccessListIsNotRetried() async throws {
        let sse = MockSSETransport([.rest("proxy-not-whitelisted")])
        await #expect(throws: JarelaError.notOnAccessList(identity: "stranger@example.com")) {
            _ = try await collect(client(sse).runStream(threadID: "t"))
        }
        #expect(sse.requests.count == 1)
    }

    @Test func lockedStatesSurfaceWithoutRetrying() async throws {
        for (fixture, kind) in [("proxy-screen-locked", LockKind.screen), ("proxy-master-key-locked", .masterKey)] {
            let sse = MockSSETransport([.rest(fixture)])
            await #expect(throws: JarelaError.locked(kind)) {
                _ = try await collect(client(sse).runStream(threadID: "t"))
            }
            #expect(sse.requests.count == 1)
        }
    }

    @Test func serverErrorsAreRetriedThenGiveUp() async throws {
        let failing = ScriptedConnection(status: 502, headers: ["Content-Type": "text/plain"], chunks: [Array("bad gateway".utf8)])
        let sse = MockSSETransport([failing, failing, failing])
        let sleeper = SleepRecorder()
        let error = await #expect(throws: JarelaError.self) {
            _ = try await collect(client(sse, sleeper: sleeper, policy: ReconnectPolicy(maxConsecutiveFailures: 2)).runStream(threadID: "t"))
        }
        #expect(error == .server(status: 502, message: "bad gateway"))
        #expect(sse.requests.count == 3)
        #expect(sleeper.recorded == [.milliseconds(500), .milliseconds(1000)])
    }

    @Test func repeatedDropsWithoutDataEndAsInterrupted() async throws {
        let sse = MockSSETransport(Array(repeating: ScriptedConnection(ending: .fail(URLError(.networkConnectionLost))), count: 4))
        await #expect(throws: JarelaError.streamInterrupted) {
            _ = try await collect(client(sse, policy: ReconnectPolicy(maxConsecutiveFailures: 3)).runStream(threadID: "t"))
        }
        #expect(sse.requests.count == 4)
    }

    @Test func receivingDataResetsTheFailureCount() async throws {
        let drop = ScriptedConnection.truncated("run-normal.sse", afterEvents: 1, ending: .fail(URLError(.networkConnectionLost)))
        let more = ScriptedConnection.truncated("run-resume-after-4.sse", afterEvents: 1, ending: .fail(URLError(.networkConnectionLost)))
        let finish = ScriptedConnection.ok(Data("id: \(runID):8\ndata: {\"type\":\"done\"}\n\n".utf8))
        let sse = MockSSETransport([drop, more, finish])
        let sleeper = SleepRecorder()
        let chunks = try await collect(client(sse, sleeper: sleeper, policy: ReconnectPolicy(maxConsecutiveFailures: 1)).runStream(threadID: "t"))
        #expect(chunks.last == .done(DoneInfo()))
        #expect(sleeper.recorded == [.milliseconds(500), .milliseconds(500)])
    }

    @Test func theServersRetryFieldSetsTheReconnectDelay() async throws {
        let first = ScriptedConnection.ok(Data("retry: 1500\nid: r:1\ndata: {\"type\":\"text_delta\",\"delta\":\"a\"}\n\n".utf8), ending: .eof)
        let second = ScriptedConnection.ok(Data("data: {\"type\":\"done\"}\n\n".utf8))
        let sse = MockSSETransport([first, second])
        let sleeper = SleepRecorder()
        _ = try await collect(client(sse, sleeper: sleeper).runStream(threadID: "t"))
        #expect(sleeper.recorded == [.milliseconds(1500)])
    }

    @Test func aNonEventStreamResponseIsRejected() async throws {
        let html = ScriptedConnection(status: 200, headers: ["Content-Type": "text/html"], chunks: [Array("<html>login</html>".utf8)])
        let sse = MockSSETransport([html])
        await #expect(throws: JarelaError.self) {
            _ = try await collect(client(sse).runStream(threadID: "t"))
        }
        #expect(sse.requests.count == 1)
    }

    @Test func stoppingEarlyCancelsTheConnection() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("run-normal.sse"), ending: .hang)])
        var seen = 0
        for try await _ in client(sse).runStream(threadID: "t") {
            seen += 1
            if seen == 2 { break }
        }
        // The consumer left; the underlying byte stream must be torn down.
        for _ in 0..<50 where sse.cancelled == 0 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(sse.cancelled == 1)
    }

    @Test func nativeRequestsCarryNeitherOriginNorSecFetchSite() async throws {
        // proxy.ts lets a mutating request through only when both are absent or same-origin.
        let sse = MockSSETransport([.ok(Fixtures.data("run-none.sse"))])
        _ = try await collect(client(sse).runStream(threadID: "t"))
        let request = try #require(sse.requests.first)
        #expect(header(request, "Origin") == nil)
        #expect(header(request, "Sec-Fetch-Site") == nil)
    }
}

@Suite("Events stream: foreground notification feed")
struct EventsStreamTests {
    @Test func decodesEveryEventFromTheRealBus() async throws {
        let sse = MockSSETransport([.ok(Fixtures.data("events.sse"), ending: .hang)])
        var received: [AppEvent] = []
        for try await event in client(sse).eventStream() {
            received.append(event)
            if received.count == 7 { break }
        }
        #expect(received.count == 7)
        #expect(received.last == .activityUpdate(activeRuns: 0))
        #expect(sse.requests.first?.url?.path == "/api/v1/events")
        #expect(sse.requests.first?.url?.query == nil)
    }

    @Test func reconnectsWithTheNewestTimestampAndNeverSendsLastEventID() async throws {
        let sse = MockSSETransport([
            .ok(Fixtures.data("events.sse"), ending: .eof),
            .ok(Fixtures.data("events-since-4.sse"), ending: .hang),
        ])
        var received: [AppEvent] = []
        for try await event in client(sse).eventStream(since: 5) {
            received.append(event)
            if received.count == 10 { break }
        }
        #expect(sse.requests.count == 2)
        #expect(sse.requests[0].url?.query == "since=5")
        #expect(sse.requests[1].url?.query == "since=1700000000006")
        #expect(header(sse.requests[1], "Last-Event-ID") == nil)
    }

    @Test func keepsReconnectingForeverWhenAllowed() async throws {
        var script = Array(repeating: ScriptedConnection(ending: .fail(URLError(.notConnectedToInternet))), count: 6)
        script.append(.ok(Fixtures.data("events-since-4.sse"), ending: .hang))
        let sse = MockSSETransport(script)
        var first: AppEvent?
        for try await event in client(sse, policy: ReconnectPolicy(maxConsecutiveFailures: nil)).eventStream() {
            first = event
            break
        }
        #expect(first != nil)
        #expect(sse.requests.count == 7)
    }

    @Test func accessErrorsStopTheFeedInsteadOfLooping() async throws {
        let sse = MockSSETransport([.rest("proxy-no-identity")])
        await #expect(throws: JarelaError.noTailscaleIdentity) {
            _ = try await collect(client(sse, policy: ReconnectPolicy(maxConsecutiveFailures: nil)).eventStream())
        }
    }
}
