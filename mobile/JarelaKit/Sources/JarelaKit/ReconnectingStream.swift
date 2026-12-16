import Foundation

public typealias Sleeper = @Sendable (Duration) async throws -> Void

/// How hard a stream tries to come back after the connection drops.
public struct ReconnectPolicy: Sendable, Equatable {
    /// Consecutive drops without receiving any event before giving up. `nil` never gives up.
    public var maxConsecutiveFailures: Int?
    public var baseDelay: Duration
    public var maxDelay: Duration

    public init(maxConsecutiveFailures: Int?, baseDelay: Duration = .milliseconds(500), maxDelay: Duration = .seconds(10)) {
        self.maxConsecutiveFailures = maxConsecutiveFailures
        self.baseDelay = baseDelay
        self.maxDelay = maxDelay
    }

    /// A run reply: a few attempts, then tell the user. The reply keeps running on the host.
    public static let run = ReconnectPolicy(maxConsecutiveFailures: 5)
    /// The notification feed: keep trying for as long as the app is in the foreground.
    public static let events = ReconnectPolicy(maxConsecutiveFailures: nil)

    func delay(afterFailures failures: Int) -> Duration {
        var delay = baseDelay
        for _ in 1..<max(1, failures) {
            delay = min(delay * 2, maxDelay)
        }
        return min(delay, maxDelay)
    }
}

/// What a reconnect must carry over from the previous connection.
struct StreamCursor: Sendable, Equatable {
    /// The run stream resumes with the `Last-Event-ID` header.
    var lastEventID: String?
    /// The events stream has no SSE ids; it resumes with `?since=<bus timestamp>`.
    var since: Int64?
}

extension JarelaError {
    fileprivate var isRetryable: Bool {
        switch self {
        case .server, .transport, .streamInterrupted: true
        default: false
        }
    }
}

/// Opens an SSE endpoint, decodes its events and reconnects when the connection drops.
///
/// - 4xx answers (not whitelisted, locked, not found) end the stream with the mapped error:
///   retrying cannot fix them.
/// - Network errors, 5xx answers and a clean close without a terminal event reconnect with the
///   cursor of the last event received.
/// - The stream finishes after the first element for which `isTerminal` is true, or when the
///   consumer stops iterating.
func reconnectingStream<Element: Sendable>(
    transport: any SSETransport,
    policy: ReconnectPolicy,
    sleep: @escaping Sleeper,
    initial: StreamCursor = StreamCursor(),
    makeRequest: @escaping @Sendable (StreamCursor) -> URLRequest,
    decode: @escaping @Sendable (SSEEvent) -> Element?,
    timestamp: @escaping @Sendable (Element) -> Int64? = { _ in nil },
    isTerminal: @escaping @Sendable (Element) -> Bool = { _ in false }
) -> AsyncThrowingStream<Element, any Error> {
    AsyncThrowingStream { continuation in
        let task = Task {
            do {
                try await drive(
                    transport: transport, policy: policy, sleep: sleep, cursor: initial, makeRequest: makeRequest,
                    decode: decode, timestamp: timestamp, isTerminal: isTerminal, continuation: continuation
                )
                continuation.finish()
            } catch is CancellationError {
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
    }
}

private func drive<Element: Sendable>(
    transport: any SSETransport,
    policy: ReconnectPolicy,
    sleep: Sleeper,
    cursor initial: StreamCursor,
    makeRequest: @Sendable (StreamCursor) -> URLRequest,
    decode: @Sendable (SSEEvent) -> Element?,
    timestamp: @Sendable (Element) -> Int64?,
    isTerminal: @Sendable (Element) -> Bool,
    continuation: AsyncThrowingStream<Element, any Error>.Continuation
) async throws {
    var cursor = initial
    var failures = 0
    var serverRetry: Duration?

    while true {
        try Task.checkCancellation()
        var receivedEvent = false
        var dropped: JarelaError = .streamInterrupted
        do {
            let connection = try await transport.open(makeRequest(cursor))
            try await requireEventStream(connection)
            var parser = SSEParser()
            for try await chunk in connection.chunks {
                for event in parser.feed(chunk) {
                    receivedEvent = true
                    if let id = event.id { cursor.lastEventID = id }
                    if let ms = parser.retryMilliseconds { serverRetry = .milliseconds(ms) }
                    guard let element = decode(event) else { continue }
                    if let ts = timestamp(element) { cursor.since = max(cursor.since ?? 0, ts) }
                    continuation.yield(element)
                    if isTerminal(element) { return }
                }
            }
        } catch let error as JarelaError {
            guard error.isRetryable else { throw error }
            dropped = error
        } catch {
            try Task.checkCancellation()
            dropped = .transport(error.localizedDescription)
        }
        try Task.checkCancellation()

        failures = receivedEvent ? 0 : failures + 1
        if let limit = policy.maxConsecutiveFailures, failures > limit {
            if case .server = dropped { throw dropped }
            throw JarelaError.streamInterrupted
        }
        try await sleep(serverRetry ?? policy.delay(afterFailures: failures))
    }
}

/// Maps a non-event-stream answer (an error status, or a proxy's HTML page) to a `JarelaError`.
private func requireEventStream(_ connection: SSEConnection) async throws {
    let response = connection.response
    let isStream = response.value(forHTTPHeaderField: "Content-Type")?.lowercased().contains("text/event-stream") == true
    if (200..<300).contains(response.statusCode), isStream { return }

    var body = Data()
    do {
        for try await chunk in connection.chunks {
            body.append(contentsOf: chunk)
            if body.count > 4096 { break }
        }
    } catch {
        // The status is what matters; a broken error body is not worth surfacing.
    }
    if (200..<300).contains(response.statusCode) {
        throw JarelaError.decoding("Expected an event stream but the server sent \(response.value(forHTTPHeaderField: "Content-Type") ?? "no content type").")
    }
    throw JarelaError.from(status: response.statusCode, body: body, headers: headerDictionary(response))
}

func headerDictionary(_ response: HTTPURLResponse) -> [String: String] {
    var headers: [String: String] = [:]
    for (key, value) in response.allHeaderFields {
        if let key = key as? String, let value = value as? String { headers[key] = value }
    }
    return headers
}
