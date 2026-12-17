import Foundation
import Testing
@testable import JarelaKit

/// Every body comes from a captured response: proxy.ts for 403/423, the route
/// handlers for the rest.
private func map(_ fixture: String, headers: [String: String] = [:]) -> JarelaError {
    let response = Fixtures.rest(fixture)
    return JarelaError.from(status: response.status, body: response.body, headers: headers)
}

@Suite("JarelaError mapping")
struct ErrorMappingTests {
    @Test func notOnTheAccessListNamesTheIdentity() {
        #expect(map("proxy-not-whitelisted") == .notOnAccessList(identity: "stranger@example.com"))
    }

    @Test func missingTailscaleIdentity() {
        #expect(map("proxy-no-identity") == .noTailscaleIdentity)
    }

    @Test func masterKeyLockedVersusScreenLocked() {
        #expect(map("proxy-master-key-locked") == .locked(.masterKey))
        #expect(map("proxy-screen-locked") == .locked(.screen))
    }

    @Test func notFoundCarriesTheServerMessage() {
        let body = Data(#"{"error":"Not found"}"#.utf8)
        #expect(JarelaError.from(status: 404, body: body, headers: [:]) == .notFound("Not found"))
    }

    @Test func rateLimitedReadsRetryAfter() {
        let body = Data(#"{"error":"rate-limited","retry_after_ms":2500}"#.utf8)
        #expect(JarelaError.from(status: 429, body: body, headers: ["Retry-After": "3"]) == .rateLimited(retryAfter: 3))
        #expect(JarelaError.from(status: 429, body: body, headers: [:]) == .rateLimited(retryAfter: 2.5))
    }

    @Test func otherServerErrorsKeepStatusAndMessage() {
        let body = Data(#"{"error":"boom"}"#.utf8)
        #expect(JarelaError.from(status: 500, body: body, headers: [:]) == .server(status: 500, message: "boom"))
        #expect(JarelaError.from(status: 502, body: Data(), headers: [:]) == .server(status: 502, message: "HTTP 502"))
    }

    // Bodies below are the real handlers' output (capture-fixtures.test.ts).
    @Test func deviceEnrolmentFailuresAreMapped() {
        #expect(map("device-enrol-invalid-pin") == .invalidPIN)
        #expect(map("device-enrol-bad-pin") == .badPIN)
        #expect(map("device-enrol-no-pin") == .noPIN)
        #expect(map("device-enrol-device-limit") == .deviceLimit)
        #expect(map("device-enrol-master-key-locked") == .locked(.masterKey))
    }

    @Test func deviceUnlockFailuresAreMapped() {
        #expect(map("device-unlock-invalid-device") == .invalidDevice)
        #expect(map("device-unlock-no-pin") == .noPIN)
        #expect(map("device-unlock-master-key-locked") == .locked(.masterKey))
    }

    @Test func aCapturedRateLimitCarriesItsRetryAfter() {
        let response = Fixtures.rest("device-unlock-rate-limited")
        #expect(JarelaError.from(status: response.status, body: response.body, headers: response.headers) == .rateLimited(retryAfter: 30))
    }

    @Test func otherUnauthorizedBodiesStayForbidden() {
        // Hand-written: a 401 from something that is not these routes (an upstream proxy) must not be read as a PIN error.
        let body = Data(#"{"error":"something-else"}"#.utf8)
        #expect(JarelaError.from(status: 401, body: body, headers: [:]) == .forbidden("something-else"))
    }

    @Test func deviceLimitNamesTheSettingToRaise() {
        let text = JarelaError.deviceLimit.errorDescription ?? ""
        #expect(text.contains("maximum number of Face ID devices"))
        #expect(text.contains("JARELA_SCREEN_UNLOCK_MAX_DEVICES"))
    }

    @Test func everyErrorHasAHumanDescription() {
        let all: [JarelaError] = [
            .notOnAccessList(identity: "a@b"), .noTailscaleIdentity, .forbidden("x"),
            .locked(.masterKey), .locked(.screen), .notFound("m"), .rateLimited(retryAfter: nil),
            .server(status: 500, message: "m"), .transport("m"), .decoding("m"), .invalidBaseURL("m"),
            .invalidPIN, .badPIN, .noPIN, .deviceLimit, .invalidDevice,
        ]
        for error in all { #expect(!(error.errorDescription ?? "").isEmpty, "\(error)") }
    }
}
