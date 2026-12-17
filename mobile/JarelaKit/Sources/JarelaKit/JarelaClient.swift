import Foundation

/// The server calls the iOS shell makes itself. The web UI makes every other call from inside its web view.
/// See ADR-0154 for the route list and its stability.
public struct JarelaClient: Sendable {
    public let baseURL: URL
    private let http: any HTTPTransport

    public init(baseURL: URL, http: any HTTPTransport) {
        self.baseURL = baseURL
        self.http = http
    }

    /// A client backed by one shared `URLSession`.
    public static func live(baseURL: URL) -> JarelaClient {
        JarelaClient(baseURL: baseURL, http: URLSessionTransport())
    }

    /// `GET /api/v1/health/liveness`: also reachable while locked, so it tells "server up" from "server locked".
    public func liveness() async throws -> Liveness {
        try decode(try await get("/health/liveness"))
    }

    /// `GET /api/v1/agents`: names for approval alerts.
    public func agents() async throws -> [Agent] {
        try decode(try await get("/agents"))
    }

    /// `GET /api/v1/pending-actions?status=pending`
    public func pendingActions() async throws -> [PendingAction] {
        try decode(try await get("/pending-actions", query: [URLQueryItem(name: "status", value: "pending")]))
    }

    /// `GET /api/v1/security/state`: lock flags only. A passive read: it does not reset the server's idle timer.
    public func securityState() async throws -> SecurityState {
        try decode(try await get("/security/state"))
    }

    /// `POST /api/v1/security/devices`: enrol this phone for Face ID unlock and return its `device_id`.
    /// The PIN is sent once in the request body and is not kept; the secret is the caller's 43-character value.
    public func enrolDevice(pin: String, label: String, secret: String) async throws -> String {
        let body = EnrolBody(pin: pin, label: label, secret: secret)
        let created: EnrolResponse = try decode(try await post("/security/devices", body: body))
        return created.deviceID
    }

    /// `POST /api/v1/security/device-unlock`: clears the idle screen lock only. Throws `.invalidDevice` or `.noPIN`
    /// when the server will never accept this credential.
    public func deviceUnlock(deviceID: String, secret: String) async throws {
        _ = try await post("/security/device-unlock", body: UnlockBody(deviceID: deviceID, secret: secret))
    }
}

private struct EnrolBody: Encodable {
    let pin: String
    let label: String
    let secret: String
}

private struct EnrolResponse: Decodable {
    let deviceID: String
    enum CodingKeys: String, CodingKey { case deviceID = "device_id" }
}

private struct UnlockBody: Encodable {
    let deviceID: String
    let secret: String
    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case secret
    }
}

// MARK: - Plumbing

extension JarelaClient {
    static func url(_ base: URL, _ path: String, query: [URLQueryItem] = []) -> URL {
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false) ?? URLComponents()
        components.percentEncodedPath = "/api/v1" + path
        components.queryItems = query.isEmpty ? nil : query
        return components.url ?? base
    }

    /// A plain GET: no `Origin` and no `Sec-Fetch-Site`, and no credentials. Access is the Tailscale identity.
    private func get(_ path: String, query: [URLQueryItem] = []) async throws -> Data {
        var request = URLRequest(url: Self.url(baseURL, path, query: query))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return try await send(request)
    }

    /// A POST with a JSON body. Same header rule as `get`: `validateRequestOrigin` accepts a mutating request
    /// that carries neither `Origin` nor `Sec-Fetch-Site`. The body is never logged.
    private func post(_ path: String, body: some Encodable) async throws -> Data {
        var request = URLRequest(url: Self.url(baseURL, path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            request.httpBody = try JSONEncoder().encode(body)
        } catch {
            throw JarelaError.decoding("could not encode the request")
        }
        return try await send(request)
    }

    private func send(_ request: URLRequest) async throws -> Data {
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

    private func headerDictionary(_ response: HTTPURLResponse) -> [String: String] {
        var result: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            if let key = key as? String, let value = value as? String { result[key] = value }
        }
        return result
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw JarelaError.decoding(String(describing: error))
        }
    }
}
