import Foundation

public enum LockKind: Equatable, Sendable {
    /// The master key is locked (`error: "locked"`); unlock with the PIN.
    case masterKey
    /// Idle screen lock (`error: "screen-locked"`); verify the PIN.
    case screen
}

/// Everything the client can fail with, mapped from the status codes and bodies
/// the server really sends (proxy.ts for 403/423, the route handlers otherwise).
public enum JarelaError: Error, Equatable, Sendable {
    /// 403 from proxy.ts: a Tailscale identity arrived but is not whitelisted.
    case notOnAccessList(identity: String?)
    /// 403 from proxy.ts: no `Tailscale-User-Login` header. The request did not come through `tailscale serve`.
    case noTailscaleIdentity
    /// 403 `loopback-only`: execute_skill / execute_workflow / authoring_operation approvals refuse remote callers.
    case loopbackOnly
    case forbidden(String)
    case locked(LockKind)
    case invalidPIN
    case conflict(code: String?, message: String)
    case notFound(String)
    case badRequest(String)
    case rateLimited(retryAfter: TimeInterval?)
    case queueFull
    case server(status: Int, message: String)
    case transport(String)
    case decoding(String)
    case invalidBaseURL(String)
    case streamInterrupted

    public static func from(status: Int, body: Data, headers: [String: String]) -> JarelaError {
        let parsed = ErrorBody(body)
        let message = parsed.error ?? parsed.text
        switch status {
        case 400:
            return .badRequest(message ?? "Bad request")
        case 401:
            return parsed.error == "invalid-pin" ? .invalidPIN : .forbidden(message ?? "Unauthorized")
        case 403:
            return forbidden(parsed)
        case 404:
            return .notFound(message ?? "Not found")
        case 409:
            let code = parsed.code ?? parsed.reason
            return .conflict(code: code, message: message ?? code ?? "HTTP 409")
        case 423:
            return .locked(parsed.error == "screen-locked" ? .screen : .masterKey)
        case 429:
            return .rateLimited(retryAfter: retryAfter(headers: headers, body: parsed))
        case 503 where parsed.code == "queue_full":
            return .queueFull
        default:
            return .server(status: status, message: message ?? "HTTP \(status)")
        }
    }

    private static func forbidden(_ body: ErrorBody) -> JarelaError {
        if body.error == "loopback-only" { return .loopbackOnly }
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

    /// Server errors are either JSON (`{ error, code?, reason?, retry_after_ms? }`) or plain text (proxy.ts).
    private struct ErrorBody {
        var error: String?
        var code: String?
        var reason: String?
        var retryAfterMs: Int?
        var text: String?

        init(_ data: Data) {
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                error = object["error"] as? String
                code = object["code"] as? String
                reason = object["reason"] as? String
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
        case .loopbackOnly:
            "This approval can only be given on the host machine."
        case .forbidden(let message):
            "Access was refused: \(message)"
        case .locked(.masterKey):
            "Jarela is locked. Enter the PIN to unlock it."
        case .locked(.screen):
            "Jarela's screen lock is on. Enter the PIN to continue."
        case .invalidPIN:
            "That PIN is not correct."
        case .conflict(_, let message):
            message
        case .notFound(let message):
            message
        case .badRequest(let message):
            message
        case .rateLimited(let retryAfter):
            "Too many attempts. Try again\(retryAfter.map { " in \(Int($0.rounded(.up))) s" } ?? " shortly")."
        case .queueFull:
            "This conversation's queue is full. Wait for the current replies to finish."
        case .server(let status, let message):
            "Server error \(status): \(message)"
        case .transport(let message):
            "Could not reach Jarela: \(message)"
        case .decoding(let message):
            "Unexpected response from Jarela: \(message)"
        case .invalidBaseURL(let message):
            message
        case .streamInterrupted:
            "The connection dropped before the reply finished. The reply continues on the host; reopen the conversation to see it."
        }
    }
}
