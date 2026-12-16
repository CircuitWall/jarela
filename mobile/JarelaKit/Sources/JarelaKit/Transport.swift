import Foundation

/// Plain request/response HTTP. A protocol so tests can answer with captured responses.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// An open `text/event-stream` response. `chunks` yields raw bytes in whatever
/// pieces the transport received them; line splitting is the parser's job.
public struct SSEConnection: Sendable {
    public let response: HTTPURLResponse
    public let chunks: AsyncThrowingStream<[UInt8], any Error>

    public init(response: HTTPURLResponse, chunks: AsyncThrowingStream<[UInt8], any Error>) {
        self.response = response
        self.chunks = chunks
    }
}

public protocol SSETransport: Sendable {
    func open(_ request: URLRequest) async throws -> SSEConnection
}

/// The production transport: `URLSession.data(for:)` and `URLSession.bytes(for:)`.
public struct URLSessionTransport: HTTPTransport, SSETransport {
    private let session: URLSession

    public init(session: URLSession = URLSessionTransport.makeSession()) {
        self.session = session
    }

    /// No cache, no cookies, no credentials storage: the client holds no session
    /// state, because access is decided by the Tailscale identity the host sees.
    public static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration)
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        return (data, http)
    }

    public func open(_ request: URLRequest) async throws -> SSEConnection {
        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        let chunks = AsyncThrowingStream<[UInt8], any Error> { continuation in
            let task = Task {
                do {
                    // Hand over whole lines. `bytes.lines` would drop the blank lines that end events.
                    var line: [UInt8] = []
                    for try await byte in bytes {
                        line.append(byte)
                        if byte == 0x0A {
                            continuation.yield(line)
                            line.removeAll(keepingCapacity: true)
                        }
                    }
                    if !line.isEmpty { continuation.yield(line) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
        return SSEConnection(response: http, chunks: chunks)
    }
}
