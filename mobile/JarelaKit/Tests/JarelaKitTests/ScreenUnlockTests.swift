import Foundation
import Testing
@testable import JarelaKit

/// Every `SecurityState` here is decoded from a body the real `GET /security/state` handler produced.
private func state(_ fixture: String) throws -> SecurityState {
    try JSONDecoder().decode(SecurityState.self, from: Fixtures.rest(fixture).body)
}

@Suite("SecurityState")
struct SecurityStateTests {
    @Test func decodesTheLockFlagsTheShellNeeds() throws {
        let s = try state("security-state-unlocked")
        #expect(s.pinEnabled)
        #expect(!s.screenLocked)
        #expect(!s.masterKeyLocked)
        #expect(s.idleTimeoutMs == 3_600_000)
    }

    @Test func aScreenLockIsNotAMasterKeyLock() throws {
        let s = try state("security-state-screen-locked")
        #expect(s.screenLocked)
        #expect(!s.masterKeyLocked)
    }

    @Test func aLockedMasterKeyIsReported() throws {
        let s = try state("security-state-master-key-locked")
        #expect(s.masterKeyLocked)
        #expect(!s.screenLocked)
    }

    @Test func anUnknownMasterKeyStateCountsAsLocked() throws {
        // A server that reports no state yet (or a new one) must never trigger a Face ID prompt. Hand-written
        // on purpose: the real route cannot be made to emit a state it does not have.
        let body = Data(#"{"state":null,"source":null,"pin_enabled":true,"screen_locked":true,"idle_timeout_ms":1}"#.utf8)
        #expect(try JSONDecoder().decode(SecurityState.self, from: body).masterKeyLocked)
    }
}

@Suite("DeviceSecret")
struct DeviceSecretTests {
    private let fixed: (Int) -> [UInt8] = { n in (0..<n).map { UInt8($0 &* 7 &+ 3) } }

    @Test func is43UnpaddedBase64urlCharacters() throws {
        let secret = try #require(DeviceSecret.generate(randomBytes: fixed))
        #expect(secret.count == 43)
        #expect(secret.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") })
        #expect(!secret.contains("="))
        #expect(DeviceSecret.isValid(secret))
    }

    @Test func asksForExactly32Bytes() {
        nonisolated(unsafe) var asked: [Int] = []
        _ = DeviceSecret.generate { n in asked.append(n); return Array(repeating: 0, count: n) }
        #expect(asked == [32])
    }

    @Test func isDeterministicForAGivenGenerator() {
        #expect(DeviceSecret.generate(randomBytes: fixed) == DeviceSecret.generate(randomBytes: fixed))
    }

    @Test func usesTheUrlSafeAlphabet() throws {
        // 0xFB 0xFF repeated encodes to "+/" in plain base64, "-_" in base64url.
        let secret = try #require(DeviceSecret.generate { n in (0..<n).map { $0 % 2 == 0 ? 0xFB : 0xFF } })
        #expect(secret.contains("-") || secret.contains("_"))
        #expect(!secret.contains("+") && !secret.contains("/"))
    }

    @Test func twoRealGenerationsDiffer() throws {
        let real: (Int) -> [UInt8] = { n in (0..<n).map { _ in UInt8.random(in: 0...255) } }
        let a = try #require(DeviceSecret.generate(randomBytes: real))
        let b = try #require(DeviceSecret.generate(randomBytes: real))
        #expect(a != b)
    }

    @Test func aShortOrFailedGeneratorYieldsNoSecretRatherThanAWeakOne() {
        #expect(DeviceSecret.generate { _ in [] } == nil)
        #expect(DeviceSecret.generate { n in Array(repeating: 1, count: n - 1) } == nil)
        #expect(DeviceSecret.generate { n in Array(repeating: 1, count: n + 1) } == nil)
    }

    @Test func validationMatchesTheServerShape() {
        #expect(DeviceSecret.isValid(String(repeating: "A", count: 43)))
        #expect(DeviceSecret.isValid(String(repeating: "-", count: 43)))
        #expect(!DeviceSecret.isValid(String(repeating: "A", count: 42)))
        #expect(!DeviceSecret.isValid(String(repeating: "A", count: 44)))
        #expect(!DeviceSecret.isValid(String(repeating: "A", count: 42) + "="))
        #expect(!DeviceSecret.isValid(String(repeating: "A", count: 42) + "+"))
        #expect(!DeviceSecret.isValid(String(repeating: "A", count: 42) + "é"))
        #expect(!DeviceSecret.isValid(""))
    }
}

@Suite("DeviceCredential")
struct DeviceCredentialTests {
    @Test func roundTripsThroughJSON() throws {
        let credential = DeviceCredential(deviceID: "abc", secret: String(repeating: "A", count: 43))
        let decoded = try JSONDecoder().decode(DeviceCredential.self, from: JSONEncoder().encode(credential))
        #expect(decoded == credential)
    }

    @Test func neverPrintsTheSecret() {
        let secret = String(repeating: "Z", count: 43)
        let credential = DeviceCredential(deviceID: "abc", secret: secret)
        #expect(!"\(credential)".contains(secret))
        #expect(!String(reflecting: credential).contains(secret))
        #expect("\(credential)".contains("abc"))
    }
}

/// `#expect` cannot call a mutating method on a local, so the planner sits in a small reference wrapper.
private final class Harness {
    private var planner = ScreenUnlockPlanner()
    func prompt(_ state: SecurityState, enrolled: Bool) -> Bool { planner.shouldPrompt(state: state, enrolled: enrolled) }
    func finish(_ result: ScreenUnlockPlanner.PromptResult) -> ScreenUnlockPlanner.FollowUp { planner.finishPrompt(result) }
    func active() { planner.appBecameActive() }
}

@Suite("ScreenUnlockPlanner")
struct ScreenUnlockPlannerTests {
    private let unlocked = try! state("security-state-unlocked")
    private let screenLocked = try! state("security-state-screen-locked")
    private let masterLocked = try! state("security-state-master-key-locked")

    @Test func promptsOnceWhenTheScreenLocksAndADeviceIsEnrolled() {
        let planner = Harness()
        #expect(!planner.prompt(unlocked, enrolled: true))
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func promptsWhenTheAppStartsAlreadyLocked() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func neverPromptsWhenNothingIsEnrolled() {
        let planner = Harness()
        #expect(!planner.prompt(screenLocked, enrolled: false))
        #expect(!planner.prompt(screenLocked, enrolled: false))
    }

    @Test func enrolmentWhileLockedStillPromptsOnce() {
        let planner = Harness()
        #expect(!planner.prompt(screenLocked, enrolled: false))
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func neverPromptsWhileTheMasterKeyIsLocked() {
        let planner = Harness()
        #expect(!planner.prompt(masterLocked, enrolled: true))
        // A locked master key is not an engagement of the screen lock: unlocking it later must not be blocked.
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func neverPromptsWhileAPromptIsInFlight() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        #expect(!planner.prompt(screenLocked, enrolled: true))
        planner.active() // the Face ID sheet itself can deactivate and reactivate the app
        #expect(!planner.prompt(screenLocked, enrolled: true))
    }

    @Test func doesNotPromptAgainAfterCancelWhileTheLockStateIsUnchanged() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        #expect(planner.finish(.cancelled) == .none)
        #expect(!planner.prompt(screenLocked, enrolled: true))
        #expect(!planner.prompt(screenLocked, enrolled: true))
    }

    @Test func promptsAgainAfterCancelOnceTheAppBecomesActive() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        _ = planner.finish(.cancelled)
        planner.active()
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func promptsAgainAfterCancelOnceTheLockGoesFalseThenTrue() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        _ = planner.finish(.cancelled)
        // The user typed the PIN on the web keypad, then the idle timer locked it again.
        #expect(!planner.prompt(unlocked, enrolled: true))
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func aSuccessStartsTheNextEngagementFresh() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        #expect(planner.finish(.unlocked) == .none)
        #expect(!planner.prompt(unlocked, enrolled: true))
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func aSuccessThenAnImmediateRelockPromptsAgain() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        _ = planner.finish(.unlocked)
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func aRefusedCredentialIsForgottenAndNeverPromptedAgain() {
        for refusal in [JarelaError.invalidDevice, .noPIN] {
            let planner = Harness()
            #expect(planner.prompt(screenLocked, enrolled: true))
            #expect(planner.finish(.failed(refusal)) == .forgetCredential, "\(refusal)")
            // Even if the app has not deleted the item yet, or a new one is enrolled mid-lock.
            #expect(!planner.prompt(screenLocked, enrolled: true))
            planner.active()
            #expect(!planner.prompt(screenLocked, enrolled: true))
        }
    }

    @Test func aTransientFailureKeepsTheCredentialAndDoesNotRetryUntilTheStateChanges() {
        for failure in [JarelaError.transport("offline"), .rateLimited(retryAfter: 30), .locked(.masterKey),
                        .server(status: 500, message: "boom")] {
            let planner = Harness()
            #expect(planner.prompt(screenLocked, enrolled: true))
            #expect(planner.finish(.failed(failure)) == .none, "\(failure)")
            #expect(!planner.prompt(screenLocked, enrolled: true))
            planner.active()
            #expect(planner.prompt(screenLocked, enrolled: true))
        }
    }

    @Test func finishingWithoutAPromptIsHarmless() {
        let planner = Harness()
        #expect(planner.finish(.cancelled) == .none)
        #expect(planner.prompt(screenLocked, enrolled: true))
    }

    @Test func aForgottenCredentialStaysQuietUntilTheNextEngagement() {
        let planner = Harness()
        #expect(planner.prompt(screenLocked, enrolled: true))
        _ = planner.finish(.failed(.invalidDevice))
        #expect(!planner.prompt(unlocked, enrolled: false))
        // The user enrols again on the Settings toggle, later; a new lock engagement prompts as normal.
        #expect(planner.prompt(screenLocked, enrolled: true))
    }
}
