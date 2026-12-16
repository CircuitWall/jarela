import Foundation

/// Any JSON value. Tool arguments, tool results and approval payloads are
/// free-form on the server, so the client keeps them as data and only renders them.
public enum JSONValue: Equatable, Sendable, Codable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }

    /// A one-line rendering for lists: strings as-is, everything else as compact
    /// JSON with sorted keys, cut to `limit` characters with a trailing ellipsis.
    public func summary(limit: Int) -> String {
        let full: String
        if case .string(let value) = self {
            full = value
        } else {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            full = (try? String(data: encoder.encode(self), encoding: .utf8)) ?? ""
        }
        guard full.count > limit else { return full }
        return String(full.prefix(max(0, limit - 1))) + "…"
    }
}

/// Server timestamps are ISO 8601 with milliseconds, e.g. `2026-12-15T12:06:19.005Z`.
public enum ISO8601Timestamp {
    public static func parse(_ string: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: string) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: string)
    }
}
