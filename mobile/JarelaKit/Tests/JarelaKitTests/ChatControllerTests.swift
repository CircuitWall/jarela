import Foundation
import Testing
@testable import JarelaKit

private let base = URL(string: "https://mac.tail1234.ts.net")!
private let assistant = Agent(id: "assistant", name: "Assistant", icon: "🤖", isDefault: true)

/// Routes REST calls the way the real server answers them (captured bodies).
private final class FakeServer: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false
    private var overrides: [String: MockHTTPResult] = [:]
    private(set) var log: [String] = []

    func setBusy(_ value: Bool) { lock.withLock { busy = value } }
    func override(_ key: String, _ result: MockHTTPResult) { lock.withLock { overrides[key] = result } }
    var requests: [String] { lock.withLock { log } }

    func answer(_ request: URLRequest) -> MockHTTPResult {
        let key = "\(request.httpMethod ?? "GET") \(request.url?.path ?? "")"
        return lock.withLock {
            log.append(key)
            if let result = overrides[key] { return result }
            switch key {
            case "POST /api/v1/threads": return .fixture("thread-create")
            case "POST /api/v1/security/verify-pin", "POST /api/v1/security/unlock": return .status(200, #"{"ok":true}"#)
            case "GET /api/v1/threads/\(threadID)":
                // Same body as the real handler; `activity.busy` is what the controller reads.
                let rest = Fixtures.rest("thread-detail")
                var json = try! JSONSerialization.jsonObject(with: rest.body) as! [String: Any]
                json["activity"] = ["run": NSNull(), "queue_depth": 0, "compaction": NSNull(), "busy": busy]
                return .status(200, String(decoding: try! JSONSerialization.data(withJSONObject: json), as: UTF8.self))
            case "POST /api/v1/threads/\(threadID)/run": return .fixture("submit-accepted")
            case "PATCH /api/v1/threads/\(threadID)/run": return .fixture("steer-active-run")
            case "DELETE /api/v1/threads/\(threadID)/run": return .fixture("abort-active-run")
            default: return .status(404, #"{"error":"unexpected \#(key)"}"#)
            }
        }
    }
}

private let threadID: String = {
    let body = Fixtures.rest("thread-create").body
    return (try! JSONSerialization.jsonObject(with: body) as! [String: Any])["thread_id"] as! String
}()

@MainActor
private func makeController(
    _ server: FakeServer, _ sse: MockSSETransport
) -> ChatController {
    let http = MockHTTPTransport { server.answer($0) }
    let client = JarelaClient(
        baseURL: base, http: http, sse: sse,
        runReconnect: ReconnectPolicy(maxConsecutiveFailures: 1), sleep: { _ in }
    )
    return ChatController(agent: assistant, client: client)
}

@MainActor
private func waitUntil(_ description: String, timeout: Duration = .seconds(5), _ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
        if ContinuousClock.now > deadline { Issue.record("timed out waiting for \(description)"); return }
        try await Task.sleep(for: .milliseconds(10))
    }
}

@MainActor
@Suite("ChatController")
struct ChatControllerTests {
    @Test func loadShowsTheServersMessages() async throws {
        let server = FakeServer()
        let controller = makeController(server, MockSSETransport([]))
        await controller.load()
        #expect(controller.threadID == threadID)
        #expect(controller.messages.map(\.role) == ["user", "assistant", "assistant"])
        #expect(!controller.isRunning)
        #expect(server.requests == ["POST /api/v1/threads", "GET /api/v1/threads/\(threadID)"])
    }

    @Test func loadAttachesToARunThatIsAlreadyStreaming() async throws {
        let server = FakeServer()
        server.setBusy(true)
        let sse = MockSSETransport([.ok(Fixtures.data("run-normal.sse"))])
        let controller = makeController(server, sse)
        await controller.load()
        await controller.waitForTurn()
        #expect(sse.requests.count == 1)
        #expect(!controller.isRunning)
        #expect(controller.turn == nil)
    }

    @Test func sendSubmitsThenStreamsThenReloadsTheSavedConversation() async throws {
        let server = FakeServer()
        let sse = MockSSETransport([.ok(Fixtures.data("run-normal.sse"))])
        let controller = makeController(server, sse)
        await controller.load()

        let accepted = await controller.send("What is the weather?")
        #expect(accepted)
        await controller.waitForTurn()

        let submitIndex = try #require(server.requests.firstIndex(of: "POST /api/v1/threads/\(threadID)/run"))
        let reloads = server.requests.enumerated().filter { $0.element == "GET /api/v1/threads/\(threadID)" }
        #expect(reloads.count == 2, "load, then a reload when the turn ends")
        #expect(reloads.last!.offset > submitIndex)
        #expect(sse.requests.count == 1)
        #expect(!controller.isRunning)
        #expect(controller.turn == nil)
        #expect(controller.failure == nil)
        #expect(controller.messages.allSatisfy { !$0.id.hasPrefix("local-") }, "optimistic bubble replaced by the saved one")
    }

    @Test func theUserBubbleAppearsImmediatelyWhileTheReplyStreams() async throws {
        let server = FakeServer()
        let sse = MockSSETransport([.truncated("run-normal.sse", afterEvents: 7, ending: .hang)])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("Hello there")
        #expect(controller.messages.last?.content == "Hello there")
        #expect(controller.messages.last?.role == "user")
        try await waitUntil("streamed text") { controller.turn?.text.contains("4°C") == true }
        #expect(controller.isRunning)
        controller.stop()
    }

    @Test func aFailedTurnKeepsTheFailureForTheScreen() async throws {
        let server = FakeServer()
        let sse = MockSSETransport([.ok(Fixtures.data("run-real-no-model.sse"))])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("Hello")
        await controller.waitForTurn()
        #expect(controller.failure?.code == "no_model")
        #expect(!controller.isRunning)
    }

    @Test func aSecondMessageWhileRunningSteersInsteadOfSubmitting() async throws {
        let server = FakeServer()
        let sse = MockSSETransport([.truncated("run-normal.sse", afterEvents: 3, ending: .hang)])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("first")
        try await waitUntil("streaming") { controller.turn?.text == "Let me check" }

        let accepted = await controller.send("actually, Celsius")
        #expect(accepted)
        #expect(server.requests.contains("PATCH /api/v1/threads/\(threadID)/run"))
        #expect(server.requests.filter { $0 == "POST /api/v1/threads/\(threadID)/run" }.count == 1)
        #expect(controller.messages.last?.content == "actually, Celsius")
        controller.stop()
    }

    @Test func steeringAfterTheRunEndedFallsBackToANormalSubmit() async throws {
        let server = FakeServer()
        server.override("PATCH /api/v1/threads/\(threadID)/run", .fixture("steer-no-run"))
        let sse = MockSSETransport([
            .truncated("run-normal.sse", afterEvents: 3, ending: .hang),
            .ok(Fixtures.data("run-none.sse")),
        ])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("first")
        try await waitUntil("streaming") { controller.turn?.text == "Let me check" }
        _ = await controller.send("second")
        #expect(server.requests.filter { $0 == "POST /api/v1/threads/\(threadID)/run" }.count == 2)
        controller.stop()
    }

    @Test func aSteeredRunReattachesOnceForTheContinuation() async throws {
        let server = FakeServer()
        let gate = Gate()
        let all = Fixtures.text("run-normal.sse").components(separatedBy: "\n\n").filter { !$0.isEmpty }.map { $0 + "\n\n" }
        var first = ScriptedConnection.ok(Data(all.prefix(3).joined().utf8))
        first.gate = gate
        first.afterGate = [Array(all.dropFirst(3).joined().utf8)]
        let sse = MockSSETransport([first, .ok(Fixtures.data("run-none.sse"))])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("first")
        try await waitUntil("streaming") { controller.turn?.text == "Let me check" }
        _ = await controller.send("and one more thing")
        gate.open()
        await controller.waitForTurn()

        #expect(sse.requests.count == 2)
        #expect(sse.requests[0].url?.query == nil)
        #expect(sse.requests[1].url?.query == "await_continuation=true")
        #expect(!controller.isRunning)
    }

    @Test func abortStopsTheRunOnTheServer() async throws {
        let server = FakeServer()
        let sse = MockSSETransport([.truncated("run-normal.sse", afterEvents: 3, ending: .hang)])
        let controller = makeController(server, sse)
        await controller.load()
        _ = await controller.send("first")
        try await waitUntil("streaming") { controller.turn?.text == "Let me check" }
        await controller.abort()
        #expect(server.requests.contains("DELETE /api/v1/threads/\(threadID)/run"))
        controller.stop()
    }

    @Test func aScreenLockOnSubmitKeepsTheMessageAndAsksForThePIN() async throws {
        let server = FakeServer()
        server.override("POST /api/v1/threads/\(threadID)/run", .fixture("proxy-screen-locked"))
        let sse = MockSSETransport([])
        let controller = makeController(server, sse)
        await controller.load()
        let accepted = await controller.send("Hello")
        #expect(!accepted)
        #expect(controller.lock == .screen)
        #expect(controller.messages.last?.content != "Hello", "the optimistic bubble is withdrawn")
        #expect(sse.requests.isEmpty)

        try await controller.unlock(pin: "123456")
        #expect(controller.lock == nil)
        #expect(server.requests.contains("POST /api/v1/security/verify-pin"))
    }

    @Test func aMasterKeyLockUsesTheUnlockEndpoint() async throws {
        let server = FakeServer()
        server.override("GET /api/v1/threads/\(threadID)", .fixture("proxy-master-key-locked"))
        let controller = makeController(server, MockSSETransport([]))
        await controller.load()
        #expect(controller.lock == .masterKey)
        try await controller.unlock(pin: "123456")
        #expect(server.requests.contains("POST /api/v1/security/unlock"))
        #expect(controller.lock == nil)
    }

    @Test func accessErrorsSurfaceAsErrors() async throws {
        let server = FakeServer()
        server.override("POST /api/v1/threads", .fixture("proxy-not-whitelisted"))
        let controller = makeController(server, MockSSETransport([]))
        await controller.load()
        #expect(controller.error == .notOnAccessList(identity: "stranger@example.com"))
    }

    @Test func emptyMessagesAreNotSent() async throws {
        let server = FakeServer()
        let controller = makeController(server, MockSSETransport([]))
        await controller.load()
        let accepted = await controller.send("   \n ")
        #expect(!accepted)
        #expect(!server.requests.contains("POST /api/v1/threads/\(threadID)/run"))
    }
}
