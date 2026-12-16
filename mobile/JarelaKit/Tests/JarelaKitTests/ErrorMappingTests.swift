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

    @Test func loopbackOnlyApprovals() {
        #expect(map("approve-loopback-only") == .loopbackOnly)
    }

    @Test func crossOriginRejectionIsAPlainForbidden() {
        #expect(map("proxy-cross-origin") == .forbidden("Jarela: cross-origin request rejected (cross-site)."))
    }

    @Test func conflictsKeepTheirCodeOrReason() {
        #expect(map("steer-no-run") == .conflict(code: "no_active_run", message: "no_active_run"))
        #expect(map("deny-already-decided") == .conflict(code: nil, message: "already denied"))
    }

    @Test func notFoundCarriesTheServerMessage() {
        #expect(map("thread-not-found") == .notFound("Thread not found"))
        #expect(map("submit-unknown-thread") == .notFound("Thread not found"))
        #expect(map("thread-create-unknown-agent") == .notFound("Agent \"nope\" not found"))
    }

    @Test func rateLimitedReadsRetryAfter() {
        let body = Data(#"{"error":"rate-limited","retry_after_ms":2500}"#.utf8)
        #expect(JarelaError.from(status: 429, body: body, headers: ["Retry-After": "3"]) == .rateLimited(retryAfter: 3))
        #expect(JarelaError.from(status: 429, body: body, headers: [:]) == .rateLimited(retryAfter: 2.5))
    }

    // Not captured: the real queue is bounded by config, so the 503 shape is read from
    // app/api/v1/threads/[thread_id]/run/route.ts (`errorJson({ accepted:false, code:"queue_full", ... })`).
    @Test func queueFullFromTheRunRoute() {
        let body = Data(#"{"accepted":false,"code":"queue_full","thread_id":"t","error":"queue full"}"#.utf8)
        #expect(JarelaError.from(status: 503, body: body, headers: [:]) == .queueFull)
    }

    @Test func otherServerErrorsKeepStatusAndMessage() {
        let body = Data(#"{"error":"boom"}"#.utf8)
        #expect(JarelaError.from(status: 500, body: body, headers: [:]) == .server(status: 500, message: "boom"))
        #expect(JarelaError.from(status: 502, body: Data(), headers: [:]) == .server(status: 502, message: "HTTP 502"))
    }

    @Test func badRequestUsesTheErrorField() {
        let body = Data(#"{"error":"Request body must be valid JSON"}"#.utf8)
        #expect(JarelaError.from(status: 400, body: body, headers: [:]) == .badRequest("Request body must be valid JSON"))
    }

    @Test func everyErrorHasAHumanDescription() {
        let all: [JarelaError] = [
            .notOnAccessList(identity: "a@b"), .noTailscaleIdentity, .loopbackOnly, .forbidden("x"),
            .locked(.masterKey), .locked(.screen), .invalidPIN, .conflict(code: nil, message: "m"), .notFound("m"),
            .badRequest("m"), .rateLimited(retryAfter: nil), .queueFull, .server(status: 500, message: "m"),
            .transport("m"), .decoding("m"), .invalidBaseURL("m"), .streamInterrupted,
        ]
        for error in all { #expect(!(error.errorDescription ?? "").isEmpty, "\(error)") }
    }
}
