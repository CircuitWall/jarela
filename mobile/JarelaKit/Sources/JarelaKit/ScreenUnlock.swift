import Foundation

// Device-bound screen unlock (ADR-0155). Pure logic: the Keychain wrapper and the Face ID prompt live in the
// app. Nothing here touches Security, LocalAuthentication, UIKit or WebKit.

/// `GET /api/v1/security/state`, decoded to the fields the shell needs.
public struct SecurityState: Decodable, Equatable, Sendable {
    public let state: String?
    public let source: String?
    public let pinEnabled: Bool
    public let screenLocked: Bool
    public let idleTimeoutMs: Int

    enum CodingKeys: String, CodingKey {
        case state, source
        case pinEnabled = "pin_enabled"
        case screenLocked = "screen_locked"
        case idleTimeoutMs = "idle_timeout_ms"
    }

    /// The server reports `"unlocked"` or `"locked"` (`MasterKeyState`). Anything else, including no state yet,
    /// counts as locked: the device secret cannot clear that lock, so a prompt would be pointless.
    public var masterKeyLocked: Bool { state != "unlocked" }
}

/// The 32 random bytes a phone enrols with: base64url without padding, 43 characters, the shape the server accepts.
public enum DeviceSecret {
    public static let byteCount = 32
    public static let length = 43

    /// `randomBytes` is `SecRandomCopyBytes` in the app. Returns `nil` when the generator does not deliver exactly
    /// 32 bytes (a failed CSPRNG must never yield a short or empty secret).
    public static func generate(randomBytes: (Int) -> [UInt8]) -> String? {
        let bytes = randomBytes(byteCount)
        guard bytes.count == byteCount else { return nil }
        let encoded = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return isValid(encoded) ? encoded : nil
    }

    /// The server's shape check (`DeviceSecretSchema`): exactly 43 characters of `A-Za-z0-9_-`.
    public static func isValid(_ secret: String) -> Bool {
        let bytes = Array(secret.utf8)
        return bytes.count == length && bytes.allSatisfy { byte in
            (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte) || (0x30...0x39).contains(byte)
                || byte == 0x2D || byte == 0x5F
        }
    }
}

/// What the Keychain holds for one server. The secret never appears in a description or a log.
public struct DeviceCredential: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    public let deviceID: String
    public let secret: String

    public init(deviceID: String, secret: String) {
        self.deviceID = deviceID
        self.secret = secret
    }

    public var description: String { "DeviceCredential(deviceID: \(deviceID), secret: <redacted>)" }
    public var debugDescription: String { description }
}

/// Decides when to show the Face ID prompt. Total: no method throws and every input has an answer.
///
/// Rules (ADR-0155): at most one prompt per lock engagement; only while a credential is enrolled and the
/// master key is unlocked; never while a prompt is showing; after a cancel or a failed attempt, not again until
/// the lock goes false-then-true or the app becomes active; after the server refuses the credential, forget it.
public struct ScreenUnlockPlanner: Equatable, Sendable {
    public enum PromptResult: Equatable, Sendable {
        case unlocked
        case cancelled
        /// The server call failed. `invalidDevice` and `noPIN` mean the credential is dead.
        case failed(JarelaError)
    }

    public enum FollowUp: Equatable, Sendable {
        case none
        /// Delete the Keychain item and turn the setting off: the server will never accept it.
        case forgetCredential
    }

    /// A prompt was already made for the current lock engagement.
    private var handled = false
    private var inFlight = false
    /// The server refused the credential in this engagement; `appBecameActive` must not undo that.
    private var refused = false

    public init() {}

    /// Feed every poll result. `true` means "show Face ID now" and marks a prompt in flight until `finishPrompt`.
    public mutating func shouldPrompt(state: SecurityState, enrolled: Bool) -> Bool {
        if !state.screenLocked {
            // The engagement is over (the PIN was typed, or a device unlocked it): the next lock starts fresh.
            handled = false
            refused = false
        }
        guard state.screenLocked, enrolled, !state.masterKeyLocked, !inFlight, !handled else { return false }
        handled = true
        inFlight = true
        return true
    }

    /// Report how the prompt ended.
    public mutating func finishPrompt(_ result: PromptResult) -> FollowUp {
        inFlight = false
        switch result {
        case .unlocked:
            handled = false // the screen is unlocked; a relock is a new engagement
            return .none
        case .cancelled:
            return .none
        case .failed(let error):
            switch error {
            case .invalidDevice, .noPIN:
                refused = true
                return .forgetCredential
            default:
                return .none
            }
        }
    }

    /// The app came to the foreground: a cancelled or failed engagement may prompt once more. Ignored while a
    /// prompt is showing (the Face ID sheet can deactivate and reactivate the app) and after a refusal.
    public mutating func appBecameActive() {
        guard !inFlight, !refused else { return }
        handled = false
    }
}
