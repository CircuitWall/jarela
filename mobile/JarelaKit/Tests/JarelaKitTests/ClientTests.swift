import Foundation
import Testing
@testable import JarelaKit

private let base = URL(string: "https://mac.tail1234.ts.net")!

private func client(_ http: MockHTTPTransport) -> JarelaClient {
    JarelaClient(baseURL: base, http: http)
}

private func jsonBody(_ request: URLRequest) throws -> [String: String] {
    let data = try #require(request.httpBody)
    return try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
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

    @Test func listsPendingApprovals() async throws {
        let http = MockHTTPTransport { _ in .fixture("pending-actions") }
        let actions = try await client(http).pendingActions()
        #expect(actions.count == 3)
        #expect(http.requests.first?.url?.query == "status=pending")
    }

    @Test func livenessIsReadFromTheHealthRoute() async throws {
        let http = MockHTTPTransport { _ in .fixture("liveness") }
        #expect(try await client(http).liveness().status == "ok")
        #expect(http.requests.first?.url?.path == "/api/v1/health/liveness")
    }

    @Test func accessRefusalsAreMappedForEveryEndpoint() async throws {
        let http = MockHTTPTransport { _ in .fixture("proxy-no-identity") }
        await #expect(throws: JarelaError.noTailscaleIdentity) { _ = try await client(http).agents() }
        await #expect(throws: JarelaError.noTailscaleIdentity) { _ = try await client(http).pendingActions() }
        await #expect(throws: JarelaError.noTailscaleIdentity) { _ = try await client(http).liveness() }
    }

    @Test func aLockedServerIsReportedAsLocked() async throws {
        let masterKey = MockHTTPTransport { _ in .fixture("proxy-master-key-locked") }
        await #expect(throws: JarelaError.locked(.masterKey)) { _ = try await client(masterKey).pendingActions() }
        let screen = MockHTTPTransport { _ in .fixture("proxy-screen-locked") }
        await #expect(throws: JarelaError.locked(.screen)) { _ = try await client(screen).agents() }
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

    // proxy.ts only lets a request through when it is a plain read or carries neither header (ADR-0154).
    @Test func requestsNeverCarryOriginOrFetchMetadataOrCredentials() async throws {
        let http = MockHTTPTransport { _ in .fixture("agents-list") }
        _ = try await client(http).agents()
        let request = try #require(http.requests.first)
        #expect(request.value(forHTTPHeaderField: "Origin") == nil)
        #expect(request.value(forHTTPHeaderField: "Sec-Fetch-Site") == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
    }

    @Test func readsTheSecurityState() async throws {
        let http = MockHTTPTransport { _ in .fixture("security-state-screen-locked") }
        let state = try await client(http).securityState()
        #expect(state.screenLocked)
        #expect(http.requests.first?.url?.absoluteString == "https://mac.tail1234.ts.net/api/v1/security/state")
        #expect(http.requests.first?.httpMethod == "GET")
    }

    private let secret = String(repeating: "A", count: 43)

    @Test func enrolsADeviceAndReturnsItsID() async throws {
        let http = MockHTTPTransport { _ in .fixture("device-enrol-created") }
        let id = try await client(http).enrolDevice(pin: "135790", label: "Test iPhone", secret: secret)
        #expect(UUID(uuidString: id) != nil)
        let request = try #require(http.requests.first)
        #expect(request.url?.absoluteString == "https://mac.tail1234.ts.net/api/v1/security/devices")
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let body = try jsonBody(request)
        #expect(body == ["pin": "135790", "label": "Test iPhone", "secret": secret])
    }

    @Test func enrolmentFailuresSurfaceAsTypedErrors() async throws {
        let cases: [(String, JarelaError)] = [
            ("device-enrol-invalid-pin", .invalidPIN), ("device-enrol-bad-pin", .badPIN), ("device-enrol-no-pin", .noPIN),
            ("device-enrol-device-limit", .deviceLimit), ("device-enrol-master-key-locked", .locked(.masterKey)),
        ]
        for (fixture, expected) in cases {
            let http = MockHTTPTransport { _ in .fixture(fixture) }
            await #expect(throws: expected, "\(fixture)") {
                _ = try await client(http).enrolDevice(pin: "000000", label: "x", secret: secret)
            }
        }
    }

    @Test func unlocksWithTheDeviceCredential() async throws {
        let http = MockHTTPTransport { _ in .fixture("device-unlock-ok") }
        let id = "7d2f7a7e-0d3c-4a2c-9a1e-0b0c0d0e0f10"
        try await client(http).deviceUnlock(deviceID: id, secret: secret)
        let request = try #require(http.requests.first)
        #expect(request.url?.path == "/api/v1/security/device-unlock")
        #expect(request.httpMethod == "POST")
        let body = try jsonBody(request)
        #expect(body == ["device_id": id, "secret": secret])
    }

    @Test func unlockFailuresSurfaceAsTypedErrors() async throws {
        let cases: [(String, JarelaError)] = [
            ("device-unlock-invalid-device", .invalidDevice), ("device-unlock-no-pin", .noPIN),
            ("device-unlock-master-key-locked", .locked(.masterKey)), ("device-unlock-rate-limited", .rateLimited(retryAfter: 30)),
        ]
        for (fixture, expected) in cases {
            let http = MockHTTPTransport { _ in .fixture(fixture) }
            await #expect(throws: expected, "\(fixture)") {
                try await client(http).deviceUnlock(deviceID: "id", secret: secret)
            }
        }
    }

    @Test func anEnrolResponseWithoutADeviceIDIsADecodingError() async throws {
        // Hand-written on purpose: the real route cannot answer 201 without a device_id; this proves we do not trust it.
        let http = MockHTTPTransport { _ in .status(201, "{}") }
        let error = await #expect(throws: JarelaError.self) { _ = try await client(http).enrolDevice(pin: "135790", label: "x", secret: secret) }
        guard case .decoding? = error else { Issue.record("expected decoding error, got \(String(describing: error))"); return }
    }

    @Test func postsCarryNoOriginFetchMetadataOrCredentials() async throws {
        let enrol = MockHTTPTransport { _ in .fixture("device-enrol-created") }
        _ = try await client(enrol).enrolDevice(pin: "135790", label: "x", secret: secret)
        let unlock = MockHTTPTransport { _ in .fixture("device-unlock-ok") }
        try await client(unlock).deviceUnlock(deviceID: "id", secret: secret)
        let state = MockHTTPTransport { _ in .fixture("security-state-unlocked") }
        _ = try await client(state).securityState()
        for request in enrol.requests + unlock.requests + state.requests {
            #expect(request.value(forHTTPHeaderField: "Origin") == nil)
            #expect(request.value(forHTTPHeaderField: "Sec-Fetch-Site") == nil)
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
        }
    }
}
