import Foundation

public enum LockKind: Equatable, Sendable {
    /// The master key is locked (`error: "locked"`); the web UI shows its own unlock screen.
    case masterKey
    /// Idle screen lock (`error: "screen-locked"`); the web UI shows its own lock screen.
    case screen
}

/// Everything the client can fail with, mapped from the status codes and bodies
/// the server really sends (proxy.ts for 403/423, the route handlers otherwise).
public enum JarelaError: Error, Equatable, Sendable {
    /// 403 from proxy.ts: a Tailscale identity arrived but is not whitelisted.
    case notOnAccessList(identity: String?)
    /// 403 from proxy.ts: no `Tailscale-User-Login` header. The request did not come through `tailscale serve`.
    case noTailscaleIdentity
    case forbidden(String)
    case locked(LockKind)
    case notFound(String)
    case rateLimited(retryAfter: TimeInterval?)
    case server(status: Int, message: String)
    case transport(String)
    case decoding(String)
    case invalidBaseURL(String)
    /// 401 `invalid-pin` from `POST /security/devices`: the PIN typed was wrong.
    case invalidPIN
    /// 400 `bad-pin`: the PIN is not six digits.
    case badPIN
    /// 409 `no-pin`: the server has no PIN, so there is no screen lock to unlock.
    case noPIN
    /// 409 `device-limit`: `JARELA_SCREEN_UNLOCK_MAX_DEVICES` devices are already enrolled.
    case deviceLimit
    /// 401 `invalid-device`: unknown id, wrong secret or a different Tailscale identity (indistinguishable).
    case invalidDevice

    public static func from(status: Int, body: Data, headers: [String: String]) -> JarelaError {
        let parsed = ErrorBody(body)
        let message = parsed.error ?? parsed.text
        switch status {
        case 400 where parsed.error == "bad-pin":
            return .badPIN
        case 401 where parsed.error == "invalid-pin":
            return .invalidPIN
        case 401 where parsed.error == "invalid-device":
            return .invalidDevice
        case 401:
            return .forbidden(message ?? "Unauthorized")
        case 403:
            return forbidden(parsed)
        case 404:
            return .notFound(message ?? "Not found")
        case 409 where parsed.error == "no-pin":
            return .noPIN
        case 409 where parsed.error == "device-limit":
            return .deviceLimit
        case 423:
            return .locked(parsed.error == "screen-locked" ? .screen : .masterKey)
        case 429:
            return .rateLimited(retryAfter: retryAfter(headers: headers, body: parsed))
        default:
            return .server(status: status, message: message ?? "HTTP \(status)")
        }
    }

    private static func forbidden(_ body: ErrorBody) -> JarelaError {
        let text = body.text ?? body.error ?? "Forbidden"
        if text.contains("requires Tailscale identity passthrough") { return .noTailscaleIdentity }
        if let range = text.range(of: #"identity "([^"]*)" is not on the access list"#, options: .regularExpression) {
            let identity = text[range].split(separator: "\"", omittingEmptySubsequences: false)
            return .notOnAccessList(identity: identity.count > 1 ? String(identity[1]) : nil)
        }
        return .forbidden(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private static func retryAfter(headers: [String: String], body: ErrorBody) -> TimeInterval? {
        if let header = headers.first(where: { $0.key.lowercased() == "retry-after" })?.value,
           let seconds = TimeInterval(header) {
            return seconds
        }
        return body.retryAfterMs.map { TimeInterval($0) / 1000 }
    }

    /// Server errors are either JSON (`{ error, retry_after_ms? }`) or plain text (proxy.ts).
    private struct ErrorBody {
        var error: String?
        var retryAfterMs: Int?
        var text: String?

        init(_ data: Data) {
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                error = object["error"] as? String
                retryAfterMs = object["retry_after_ms"] as? Int
            } else if let string = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !string.isEmpty {
                text = string
            }
        }
    }
}

extension JarelaError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .notOnAccessList(let identity):
            "This device's Tailscale identity\(identity.map { " (\($0))" } ?? "") is not on Jarela's access list. Add it from the Profile panel on the host machine."
        case .noTailscaleIdentity:
            "Jarela did not see a Tailscale identity. Use the https://<host>.<tailnet>.ts.net address that `tailscale serve` provides, with Tailscale connected on this phone."
        case .forbidden(let message):
            "Access was refused: \(message)"
        case .locked(.masterKey):
            "Jarela is locked. Unlock it in the Jarela web UI."
        case .locked(.screen):
            "Jarela's screen lock is on. Unlock it in the Jarela web UI."
        case .notFound(let message):
            message
        case .rateLimited(let retryAfter):
            "Too many attempts. Try again\(retryAfter.map { " in \(Int($0.rounded(.up))) s" } ?? " shortly")."
        case .server(let status, let message):
            "Server error \(status): \(message)"
        case .transport(let message):
            "Could not reach Jarela: \(message)"
        case .decoding(let message):
            "Unexpected response from Jarela: \(message)"
        case .invalidBaseURL(let message):
            message
        case .invalidPIN:
            "That PIN is not right."
        case .badPIN:
            "The PIN must be six digits."
        case .noPIN:
            "Jarela has no PIN set, so there is no screen lock to unlock. Set a PIN in Jarela first."
        case .deviceLimit:
            "This Jarela already has the maximum number of Face ID devices. Remove an old one on the Mac, or raise JARELA_SCREEN_UNLOCK_MAX_DEVICES."
        case .invalidDevice:
            "Jarela no longer accepts this phone for Face ID unlock. Turn it on again in iOS Settings."
        }
    }
}
