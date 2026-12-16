import Foundation
import Testing
@testable import JarelaKit

private let base = URL(string: "https://mac.tail1234.ts.net")!

private func client(_ http: MockHTTPTransport) -> JarelaClient {
    JarelaClient(baseURL: base, http: http, sse: MockSSETransport([]))
}

private func body(_ request: URLRequest) -> [String: Any]? {
    request.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
}

@Suite("JarelaClient REST")
struct ClientTests {
    @Test func listsAgents() async throws {
        let http = MockHTTPTransport { _ in .fixture("agents-list") }
        let agents = try await client(http).agents()
        #expect(agents.map(\.id) == ["assistant", "researcher"])
        #expect(http.requests.first?.url?.absoluteString == "https://mac.tail1234.ts.net/api/v1/agents")
        #expect(http.requests.first?.httpMethod == "GET")
    }

    @Test func listsThreadsWithPaging() async throws {
        let http = MockHTTPTransport { _ in .fixture("threads-list") }
        let threads = try await client(http).threads(limit: 20, offset: 40)
        #expect(threads.count == 2)
        #expect(http.requests.first?.url?.query == "limit=20&offset=40")
    }

    @Test func threadForAnAgentPostsTheAgentIDAndReturnsTheExistingThread() async throws {
        let http = MockHTTPTransport { _ in .fixture("thread-create") }
        let thread = try await client(http).thread(forAgent: "assistant")
        #expect(thread.agentID == "assistant")
        let request = try #require(http.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/v1/threads")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(body(request)?["agent_id"] as? String == "assistant")
    }

    @Test func unknownAgentIsNotFound() async throws {
        let http = MockHTTPTransport { _ in .fixture("thread-create-unknown-agent") }
        await #expect(throws: JarelaError.notFound("Agent \"nope\" not found")) {
            _ = try await client(http).thread(forAgent: "nope")
        }
    }

    @Test func readsAThreadWithItsMessagesAndPagingCursor() async throws {
        let http = MockHTTPTransport { _ in .fixture("thread-detail") }
        let detail = try await client(http).threadDetail("abc", limit: 30, before: 12)
        #expect(detail.messages.count == 3)
        let components = URLComponents(url: try #require(http.requests.first?.url), resolvingAgainstBaseURL: false)
        #expect(components?.path == "/api/v1/threads/abc")
        #expect(components?.queryItems == [URLQueryItem(name: "limit", value: "30"), URLQueryItem(name: "before", value: "12")])
    }

    @Test func threadIDsArePercentEncodedInPaths() async throws {
        let http = MockHTTPTransport { _ in .fixture("thread-detail") }
        _ = try await client(http).threadDetail("a/b c")
        #expect(http.requests.first?.url?.absoluteString.contains("/api/v1/threads/a%2Fb%20c") == true)
    }

    @Test func submitReturns202AndQueuePosition() async throws {
        let http = MockHTTPTransport { _ in .fixture("submit-accepted") }
        let result = try await client(http).submitRun(threadID: "abc", message: "Hello")
        #expect(result.accepted)
        #expect(result.queuePosition == 0)
        let request = try #require(http.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/v1/threads/abc/run")
        #expect(body(request)?["message"] as? String == "Hello")
    }

    @Test func submitToAMissingThreadIsNotFound() async throws {
        let http = MockHTTPTransport { _ in .fixture("submit-unknown-thread") }
        await #expect(throws: JarelaError.notFound("Thread not found")) {
            _ = try await client(http).submitRun(threadID: "missing", message: "hi")
        }
    }

    @Test func submitWhileLockedSurfacesTheScreenLock() async throws {
        let http = MockHTTPTransport { _ in .fixture("proxy-screen-locked") }
        await #expect(throws: JarelaError.locked(.screen)) {
            _ = try await client(http).submitRun(threadID: "abc", message: "hi")
        }
    }

    @Test func steeringAnActiveRun() async throws {
        let http = MockHTTPTransport { _ in .fixture("steer-active-run") }
        let id = UUID(uuidString: "6F1C2F0E-8A4B-4C55-9D3E-0B2A7A1D9E11")!
        let outcome = try await client(http).steer(threadID: "abc", message: "actually, Celsius", requestID: id)
        #expect(outcome == .steered)
        let request = try #require(http.requests.first)
        #expect(request.httpMethod == "PATCH")
        #expect(body(request)?["message"] as? String == "actually, Celsius")
        #expect(body(request)?["request_id"] as? String == id.uuidString.lowercased())
    }

    @Test func steeringWhenNothingIsRunningTellsTheCallerToSubmitInstead() async throws {
        let http = MockHTTPTransport { _ in .fixture("steer-no-run") }
        #expect(try await client(http).steer(threadID: "abc", message: "x") == .noActiveRun)
    }

    @Test func aRetriedSteerIsReportedAsDuplicate() async throws {
        let http = MockHTTPTransport { _ in .status(200, #"{"steered":true,"duplicate":true}"#) }
        #expect(try await client(http).steer(threadID: "abc", message: "x") == .duplicate)
    }

    @Test func abortReportsWhetherARunWasStopped() async throws {
        let stopped = MockHTTPTransport { _ in .fixture("abort-active-run") }
        #expect(try await client(stopped).abort(threadID: "abc") == true)
        #expect(stopped.requests.first?.httpMethod == "DELETE")
        let idle = MockHTTPTransport { _ in .fixture("abort-no-run") }
        #expect(try await client(idle).abort(threadID: "abc") == false)
    }

    @Test func listsPendingApprovals() async throws {
        let http = MockHTTPTransport { _ in .fixture("pending-actions") }
        let actions = try await client(http).pendingActions()
        #expect(actions.count == 3)
        #expect(http.requests.first?.url?.query == "status=pending")
    }

    @Test func approveSendsNoBodyForPlainApprovals() async throws {
        let http = MockHTTPTransport { _ in .status(200, "null") }
        let result = try await client(http).approve("act-1")
        #expect(result == nil)
        let request = try #require(http.requests.first)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.path == "/api/v1/pending-actions/act-1/approve")
        #expect(request.httpBody == nil)
    }

    @Test func approveCanCarryChoiceExtras() async throws {
        let http = MockHTTPTransport { _ in .fixture("deny-ok") }
        _ = try await client(http).approve("act-1", extras: ["choice": .string("a")])
        let extras = body(try #require(http.requests.first))?["extras"] as? [String: Any]
        #expect(extras?["choice"] as? String == "a")
    }

    @Test func remoteApprovalOfExecutionKindsIsRefusedByTheServer() async throws {
        let http = MockHTTPTransport { _ in .fixture("approve-loopback-only") }
        await #expect(throws: JarelaError.loopbackOnly) { _ = try await client(http).approve("act-1") }
    }

    @Test func denyDecodesTheDecidedAction() async throws {
        let http = MockHTTPTransport { _ in .fixture("deny-ok") }
        let action = try await client(http).deny("act-1")
        #expect(action?.status == "denied")
        #expect(http.requests.first?.url?.path == "/api/v1/pending-actions/act-1/deny")
    }

    @Test func denyingAnAlreadyDecidedActionIsAConflict() async throws {
        let http = MockHTTPTransport { _ in .fixture("deny-already-decided") }
        await #expect(throws: JarelaError.conflict(code: nil, message: "already denied")) {
            _ = try await client(http).deny("act-1")
        }
    }

    @Test func securityStateAndLiveness() async throws {
        let http = MockHTTPTransport { request in
            request.url?.path == "/api/v1/security/state" ? .fixture("security-state") : .fixture("liveness")
        }
        let c = client(http)
        #expect(try await c.securityState().state == "unlocked")
        #expect(try await c.liveness().status == "ok")
    }

    @Test func unlockAndVerifyPinSendThePin() async throws {
        let http = MockHTTPTransport { _ in .status(200, #"{"ok":true}"#) }
        let c = client(http)
        try await c.unlock(pin: "123456")
        try await c.verifyPin("654321")
        #expect(http.requests.map { $0.url?.path } == ["/api/v1/security/unlock", "/api/v1/security/verify-pin"])
        #expect(body(http.requests[0])?["pin"] as? String == "123456")
        #expect(body(http.requests[1])?["pin"] as? String == "654321")
    }

    @Test func aWrongPinIsInvalidPIN() async throws {
        let http = MockHTTPTransport { _ in .status(401, #"{"error":"invalid-pin"}"#) }
        await #expect(throws: JarelaError.invalidPIN) { try await client(http).verifyPin("000000") }
    }

    @Test func verifyPinTreatsNoPinAsAlreadyUnlocked() async throws {
        // verify-pin answers 409 `no-pin` when no PIN is configured: the goal state.
        let http = MockHTTPTransport { _ in .fixture("verify-pin-no-pin") }
        try await client(http).verifyPin("123456")
    }

    @Test func accessRefusalsAreMappedForEveryEndpoint() async throws {
        let http = MockHTTPTransport { _ in .fixture("proxy-no-identity") }
        await #expect(throws: JarelaError.noTailscaleIdentity) { _ = try await client(http).agents() }
    }

    @Test func networkFailuresBecomeTransportErrors() async throws {
        let http = MockHTTPTransport { _ in .failure(URLError(.notConnectedToInternet)) }
        let error = await #expect(throws: JarelaError.self) { _ = try await client(http).agents() }
        guard case .transport? = error else { Issue.record("expected transport error, got \(String(describing: error))"); return }
    }

    @Test func undecodableBodiesBecomeDecodingErrors() async throws {
        let http = MockHTTPTransport { _ in .raw(200, "<html>captive portal</html>", contentType: "text/html") }
        let error = await #expect(throws: JarelaError.self) { _ = try await client(http).agents() }
        guard case .decoding? = error else { Issue.record("expected decoding error, got \(String(describing: error))"); return }
    }

    @Test func requestsNeverCarryOriginOrFetchMetadata() async throws {
        let http = MockHTTPTransport { _ in .status(200, #"{"ok":true}"#) }
        try await client(http).unlock(pin: "123456")
        let request = try #require(http.requests.first)
        #expect(request.value(forHTTPHeaderField: "Origin") == nil)
        #expect(request.value(forHTTPHeaderField: "Sec-Fetch-Site") == nil)
    }
}
