import Foundation

public enum SteerOutcome: Equatable, Sendable {
    case steered
    /// The same `request_id` was already applied (a retried request).
    case duplicate
    /// Nothing is running; submit a normal message instead.
    case noActiveRun
}

/// The whole server surface the iOS app uses. See ADR-0154 for the route list and its stability.
public struct JarelaClient: Sendable {
    public let baseURL: URL
    private let http: any HTTPTransport
    private let sse: any SSETransport
    private let runReconnect: ReconnectPolicy
    private let eventsReconnect: ReconnectPolicy
    private let sleep: Sleeper

    public init(
        baseURL: URL,
        http: any HTTPTransport,
        sse: any SSETransport,
        runReconnect: ReconnectPolicy = .run,
        eventsReconnect: ReconnectPolicy = .events,
        sleep: @escaping Sleeper = { try await Task.sleep(for: $0) }
    ) {
        self.baseURL = baseURL
        self.http = http
        self.sse = sse
        self.runReconnect = runReconnect
        self.eventsReconnect = eventsReconnect
        self.sleep = sleep
    }

    /// A client backed by one shared `URLSession`.
    public static func live(baseURL: URL) -> JarelaClient {
        let transport = URLSessionTransport()
        return JarelaClient(baseURL: baseURL, http: transport, sse: transport)
    }

    // MARK: Health and security

    /// `GET /api/v1/health/liveness`: also reachable while locked, so it tells "server up" from "server locked".
    public func liveness() async throws -> Liveness {
        try decode(try await get("/health/liveness"))
    }

    /// `GET /api/v1/security/state`
    public func securityState() async throws -> SecurityState {
        try decode(try await get("/security/state"))
    }

    /// `POST /api/v1/security/unlock`: decrypts the PIN-wrapped master key. `409 not-locked` already means done.
    public func unlock(pin: String) async throws {
        do {
            _ = try await send("POST", "/security/unlock", json: ["pin": pin])
        } catch JarelaError.conflict(_, let message) where message == "not-locked" {
            return
        }
    }

    /// `POST /api/v1/security/verify-pin`: clears the idle screen lock. `409 no-pin` means there is no lock to clear.
    public func verifyPin(_ pin: String) async throws {
        do {
            _ = try await send("POST", "/security/verify-pin", json: ["pin": pin])
        } catch JarelaError.conflict(_, let message) where message == "no-pin" {
            return
        }
    }

    // MARK: Agents and threads

    /// `GET /api/v1/agents`
    public func agents() async throws -> [Agent] {
        try decode(try await get("/agents"))
    }

    /// `GET /api/v1/threads`
    public func threads(limit: Int = 50, offset: Int = 0) async throws -> [ThreadSummary] {
        let query = [URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "offset", value: String(offset))]
        return try decode(try await get("/threads", query: query))
    }

    /// `POST /api/v1/threads`. Jarela keeps one thread per agent, so this returns the existing one.
    public func thread(forAgent agentID: String) async throws -> ThreadSummary {
        try decode(try await send("POST", "/threads", json: ["agent_id": agentID]))
    }

    /// `GET /api/v1/threads/{id}`. `before` is a message `seq` cursor for older pages.
    public func threadDetail(_ threadID: String, limit: Int = 50, before: Int? = nil) async throws -> ThreadDetail {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        return try decode(try await get("/threads/\(Self.segment(threadID))", query: query))
    }

    // MARK: Runs (ADR-0008)

    /// `POST /api/v1/threads/{id}/run`: queues the turn and answers `202`. Read the reply with `runStream`.
    public func submitRun(threadID: String, message: String) async throws -> SubmitResult {
        try decode(try await send("POST", "/threads/\(Self.segment(threadID))/run", json: ["message": message]))
    }

    /// `PATCH /api/v1/threads/{id}/run`: steers the run that is streaming (ADR-0080).
    public func steer(threadID: String, message: String, requestID: UUID = UUID()) async throws -> SteerOutcome {
        let body: [String: Any] = ["message": message, "request_id": requestID.uuidString.lowercased()]
        do {
            let data = try await send("PATCH", "/threads/\(Self.segment(threadID))/run", json: body)
            let duplicate = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["duplicate"] as? Bool
            return duplicate == true ? .duplicate : .steered
        } catch JarelaError.conflict(let code, _) where code == "no_active_run" {
            return .noActiveRun
        }
    }

    /// `DELETE /api/v1/threads/{id}/run`: stops the run. `false` means nothing was running.
    public func abort(threadID: String) async throws -> Bool {
        do {
            _ = try await send("DELETE", "/threads/\(Self.segment(threadID))/run")
            return true
        } catch JarelaError.notFound {
            return false
        }
    }

    /// `GET /api/v1/threads/{id}/run` as SSE. Reconnects with `Last-Event-ID`; the server answers a
    /// stale cursor with a `stream_snapshot`. Finishes after the first `done` or `error`. With no run in
    /// flight the server sends an immediate `done`. `awaitContinuation` waits for a steering follow-up run.
    public func runStream(
        threadID: String, showTools: Bool = true, showThinking: Bool = true, awaitContinuation: Bool = false
    ) -> AsyncThrowingStream<StreamChunk, any Error> {
        var query: [URLQueryItem] = []
        if !showTools { query.append(URLQueryItem(name: "show_tools", value: "false")) }
        if !showThinking { query.append(URLQueryItem(name: "show_thinking", value: "false")) }
        if awaitContinuation { query.append(URLQueryItem(name: "await_continuation", value: "true")) }
        let url = makeURL("/threads/\(Self.segment(threadID))/run", query: query)
        return reconnectingStream(
            transport: sse, policy: runReconnect, sleep: sleep,
            makeRequest: { cursor in
                var request = Self.sseRequest(url)
                if let id = cursor.lastEventID { request.setValue(id, forHTTPHeaderField: "Last-Event-ID") }
                return request
            },
            decode: { try? StreamChunk.decode($0.data) },
            isTerminal: { $0.isTerminal }
        )
    }

    // MARK: Notifications

    /// `GET /api/v1/events` as SSE. Reconnects forever with `?since=<newest ts seen>`.
    public func eventStream(since: Int64? = nil) -> AsyncThrowingStream<AppEvent, any Error> {
        let baseURL = self.baseURL
        return reconnectingStream(
            transport: sse, policy: eventsReconnect, sleep: sleep, initial: StreamCursor(since: since),
            makeRequest: { cursor in
                let query = cursor.since.map { [URLQueryItem(name: "since", value: String($0))] } ?? []
                return Self.sseRequest(Self.url(baseURL, "/events", query: query))
            },
            decode: { try? AppEvent.decode($0.data) },
            timestamp: { $0.ts }
        )
    }

    // MARK: Approvals

    /// `GET /api/v1/pending-actions?status=pending`
    public func pendingActions() async throws -> [PendingAction] {
        try decode(try await get("/pending-actions", query: [URLQueryItem(name: "status", value: "pending")]))
    }

    /// `POST /api/v1/pending-actions/{id}/approve`. `extras` carries a choice answer for `ask_choice`.
    @discardableResult
    public func approve(_ id: String, extras: [String: JSONValue]? = nil) async throws -> PendingAction? {
        let data: Data
        if let extras {
            let encoded = try JSONEncoder().encode(["extras": extras])
            data = try await send("POST", "/pending-actions/\(Self.segment(id))/approve", rawBody: encoded)
        } else {
            data = try await send("POST", "/pending-actions/\(Self.segment(id))/approve")
        }
        return try decode(data)
    }

    /// `POST /api/v1/pending-actions/{id}/deny`
    @discardableResult
    public func deny(_ id: String) async throws -> PendingAction? {
        try decode(try await send("POST", "/pending-actions/\(Self.segment(id))/deny"))
    }
}

// MARK: - Plumbing

extension JarelaClient {
    private static let unreservedSegment: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-._~")
        return set
    }()

    /// One percent-encoded path segment, so an id can never add `/` or `?`.
    static func segment(_ id: String) -> String {
        id.addingPercentEncoding(withAllowedCharacters: unreservedSegment) ?? id
    }

    static func url(_ base: URL, _ path: String, query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.percentEncodedPath = "/api/v1" + path
        components.queryItems = query.isEmpty ? nil : query
        return components.url ?? base
    }

    func makeURL(_ path: String, query: [URLQueryItem] = []) -> URL {
        Self.url(baseURL, path, query: query)
    }

    /// No `Origin` and no `Sec-Fetch-Site`: proxy.ts accepts a mutating request that carries neither.
    static func sseRequest(_ url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        request.timeoutInterval = 300
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return request
    }

    private func get(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
        try await perform(URLRequest(url: makeURL(path, query: query)))
    }

    private func send(_ method: String, _ path: String, json: [String: Any]) async throws -> Data {
        let body = try JSONSerialization.data(withJSONObject: json)
        return try await send(method, path, rawBody: body)
    }

    private func send(_ method: String, _ path: String, rawBody: Data? = nil) async throws -> Data {
        var request = URLRequest(url: makeURL(path))
        request.httpMethod = method
        if let rawBody {
            request.httpBody = rawBody
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return try await perform(request)
    }

    private func perform(_ original: URLRequest) async throws -> Data {
        var request = original
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let data: Data
        let response: HTTPURLResponse
        do {
            (data, response) = try await http.send(request)
        } catch let error as JarelaError {
            throw error
        } catch {
            throw JarelaError.transport(error.localizedDescription)
        }
        guard (200..<300).contains(response.statusCode) else {
            throw JarelaError.from(status: response.statusCode, body: data, headers: headerDictionary(response))
        }
        return data
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw JarelaError.decoding(String(describing: error))
        }
    }
}
