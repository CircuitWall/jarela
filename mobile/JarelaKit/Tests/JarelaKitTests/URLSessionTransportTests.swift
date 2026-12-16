import Foundation
import Testing
@testable import JarelaKit

/// Serves bytes through a real `URLSession`, in pieces that split lines and events,
/// so `URLSessionTransport` is exercised for real (no network involved).
final class StubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var responder: (@Sendable (URLRequest) -> (status: Int, headers: [String: String], pieces: [Data]))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let responder = Self.responder else { return }
        let answer = responder(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for piece in answer.pieces { client?.urlProtocol(self, didLoad: piece) }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@Suite("URLSessionTransport", .serialized)
struct URLSessionTransportTests {
    private func transport() -> URLSessionTransport {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return URLSessionTransport(session: URLSession(configuration: configuration))
    }

    @Test func aRealRunStreamSurvivesBlankLinesAndArbitrarySplitsThroughURLSession() async throws {
        let wire = Fixtures.data("run-normal.sse")
        let pieces = stride(from: 0, to: wire.count, by: 13).map { wire.subdata(in: $0..<min($0 + 13, wire.count)) }
        StubProtocol.responder = { _ in (200, ["Content-Type": "text/event-stream"], pieces) }

        let client = JarelaClient(
            baseURL: URL(string: "https://mac.tail1234.ts.net")!, http: transport(), sse: transport()
        )
        var state = ChatTurnState()
        var count = 0
        for try await chunk in client.runStream(threadID: "t") {
            state.apply(chunk)
            count += 1
        }
        #expect(count == 8)
        #expect(state.text == "Let me check. It is 4°C and cloudy.\nMultiline: line two.")
        #expect(state.outcome == .done)
    }

    @Test func restRequestsGoThroughURLSession() async throws {
        let body = Fixtures.rest("agents-list").body
        StubProtocol.responder = { _ in (200, ["Content-Type": "application/json"], [body]) }
        let client = JarelaClient(baseURL: URL(string: "https://mac.tail1234.ts.net")!, http: transport(), sse: transport())
        #expect(try await client.agents().count == 2)
    }

    @Test func errorStatusesComeBackAsMappedErrors() async throws {
        let refusal = Fixtures.rest("proxy-not-whitelisted")
        StubProtocol.responder = { _ in (403, ["Content-Type": "text/plain"], [refusal.body]) }
        let client = JarelaClient(baseURL: URL(string: "https://mac.tail1234.ts.net")!, http: transport(), sse: transport())
        await #expect(throws: JarelaError.notOnAccessList(identity: "stranger@example.com")) { _ = try await client.agents() }
        await #expect(throws: JarelaError.notOnAccessList(identity: "stranger@example.com")) {
            for try await _ in client.runStream(threadID: "t") {}
        }
    }
}
