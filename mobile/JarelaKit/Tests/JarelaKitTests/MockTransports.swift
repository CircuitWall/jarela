import Foundation
@testable import JarelaKit

/// One scripted SSE connection.
struct ScriptedConnection {
    enum Ending {
        case eof
        case fail(any Error)
        case hang // never ends until cancelled
    }

    var status = 200
    var headers = ["Content-Type": "text/event-stream"]
    var chunks: [[UInt8]] = []
    /// When set, the connection pauses after `chunks` until the test opens the gate, then sends `afterGate`.
    var gate: Gate?
    var afterGate: [[UInt8]] = []
    var ending: Ending = .eof

    static func ok(_ bytes: Data, chunkSize: Int = 7, ending: Ending = .eof) -> ScriptedConnection {
        let all = [UInt8](bytes)
        var chunks: [[UInt8]] = []
        var index = 0
        while index < all.count {
            chunks.append(Array(all[index..<min(index + chunkSize, all.count)]))
            index += chunkSize
        }
        return ScriptedConnection(chunks: chunks, ending: ending)
    }

    static func rest(_ fixture: String) -> ScriptedConnection {
        let response = Fixtures.rest(fixture)
        return ScriptedConnection(
            status: response.status, headers: ["Content-Type": response.contentType], chunks: [[UInt8](response.body)]
        )
    }

    /// Delivers only the first `eventCount` events of a captured stream, then breaks the connection.
    static func truncated(_ fixture: String, afterEvents eventCount: Int, ending: Ending) -> ScriptedConnection {
        let text = Fixtures.text(fixture)
        let frames = text.components(separatedBy: "\n\n").filter { !$0.isEmpty }.prefix(eventCount)
        let joined = frames.map { $0 + "\n\n" }.joined()
        return ScriptedConnection.ok(Data(joined.utf8), ending: ending)
    }
}

/// Lets a test decide when a scripted connection continues.
final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func open() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            isOpen = true
            defer { waiters.removeAll() }
            return waiters
        }
        pending.forEach { $0.resume() }
    }

    func wait() async {
        await withCheckedContinuation { continuation in
            let resumeNow = lock.withLock { () -> Bool in
                if isOpen { return true }
                waiters.append(continuation)
                return false
            }
            if resumeNow { continuation.resume() }
        }
    }
}

/// Plays scripted connections in order and records every request it receives.
final class MockSSETransport: SSETransport, @unchecked Sendable {
    private let lock = NSLock()
    private var script: [ScriptedConnection]
    private var recorded: [URLRequest] = []
    private var cancelledCount = 0

    init(_ script: [ScriptedConnection]) { self.script = script }

    var requests: [URLRequest] { lock.withLock { recorded } }
    var cancelled: Int { lock.withLock { cancelledCount } }

    func open(_ request: URLRequest) async throws -> SSEConnection {
        let step: ScriptedConnection? = lock.withLock {
            recorded.append(request)
            return script.isEmpty ? nil : script.removeFirst()
        }
        guard let step else { throw URLError(.cannotConnectToHost) }
        let response = HTTPURLResponse(url: request.url!, statusCode: step.status, httpVersion: "HTTP/1.1", headerFields: step.headers)!
        let stream = AsyncThrowingStream<[UInt8], any Error> { continuation in
            let task = Task {
                for chunk in step.chunks { continuation.yield(chunk) }
                if let gate = step.gate {
                    await gate.wait()
                    for chunk in step.afterGate { continuation.yield(chunk) }
                }
                switch step.ending {
                case .eof: continuation.finish()
                case .fail(let error): continuation.finish(throwing: error)
                case .hang: try? await Task.sleep(for: .seconds(60))
                }
            }
            continuation.onTermination = { [weak self] _ in
                task.cancel()
                self?.lock.withLock { self?.cancelledCount += 1 }
            }
        }
        return SSEConnection(response: response, chunks: stream)
    }
}

enum MockHTTPResult {
    case fixture(String)
    case status(Int, String)
    case raw(Int, String, contentType: String)
    case failure(any Error)
}

/// Answers each request from a closure and records it.
final class MockHTTPTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [URLRequest] = []
    private let handler: @Sendable (URLRequest) -> MockHTTPResult

    init(_ handler: @escaping @Sendable (URLRequest) -> MockHTTPResult) { self.handler = handler }

    var requests: [URLRequest] { lock.withLock { recorded } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { recorded.append(request) }
        switch handler(request) {
        case .fixture(let name):
            let rest = Fixtures.rest(name)
            return (rest.body, response(request, rest.status, rest.contentType))
        case .status(let code, let body):
            return (Data(body.utf8), response(request, code, "application/json"))
        case .raw(let code, let body, let contentType):
            return (Data(body.utf8), response(request, code, contentType))
        case .failure(let error):
            throw error
        }
    }

    private func response(_ request: URLRequest, _ status: Int, _ contentType: String) -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType])!
    }
}

/// Records requested delays instead of sleeping.
final class SleepRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var delays: [Duration] = []
    var recorded: [Duration] { lock.withLock { delays } }
    var sleep: Sleeper { { [self] duration in lock.withLock { delays.append(duration) } } }
}

func collect<T: Sendable>(_ stream: AsyncThrowingStream<T, any Error>) async throws -> [T] {
    var items: [T] = []
    for try await item in stream { items.append(item) }
    return items
}
