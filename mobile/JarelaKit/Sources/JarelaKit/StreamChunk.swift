import Foundation

public struct DoneInfo: Equatable, Sendable {
    public struct Usage: Equatable, Sendable {
        public var inputTokens: Int?
        public var outputTokens: Int?

        public init(inputTokens: Int? = nil, outputTokens: Int? = nil) {
            self.inputTokens = inputTokens
            self.outputTokens = outputTokens
        }
    }

    public var messageID: String?
    public var usage: Usage?
    public var provider: String?
    public var modelID: String?

    public init(messageID: String? = nil, usage: Usage? = nil, provider: String? = nil, modelID: String? = nil) {
        self.messageID = messageID
        self.usage = usage
        self.provider = provider
        self.modelID = modelID
    }
}

public struct StreamErrorInfo: Equatable, Sendable {
    public var message: String
    public var code: String
    public var credentialID: String?
    public var provider: String?

    public init(message: String, code: String, credentialID: String? = nil, provider: String? = nil) {
        self.message = message
        self.code = code
        self.credentialID = credentialID
        self.provider = provider
    }
}

public struct StreamSnapshot: Equatable, Sendable {
    public var text: String
    public var toolEvents: [StreamChunk]
    public var message: String

    public init(text: String, toolEvents: [StreamChunk], message: String) {
        self.text = text
        self.toolEvents = toolEvents
        self.message = message
    }
}

/// One frame of `GET /api/v1/threads/{id}/run`. The server flattens each chunk
/// into `{ "type": ..., ...data }` (see `attachStream` in the run route).
public enum StreamChunk: Equatable, Sendable {
    case status(phase: String, label: String)
    case textDelta(String)
    case thinkingDelta(String)
    case toolCall(id: String, name: String, arguments: JSONValue)
    case toolResult(id: String, name: String, result: JSONValue, status: String?)
    case toolProgress(id: String, name: String, text: String)
    case resetText
    case snapshot(StreamSnapshot)
    case done(DoneInfo)
    case error(StreamErrorInfo)
    case unknown(type: String)

    /// `done` and `error` end a turn. A real failed run sends two `error`
    /// frames and no `done`, so the first terminal frame is the one that counts.
    public var isTerminal: Bool {
        switch self {
        case .done, .error: true
        default: false
        }
    }

    public static func decode(_ json: String) throws -> StreamChunk {
        try decode(Data(json.utf8))
    }

    public static func decode(_ data: Data) throws -> StreamChunk {
        let raw: Raw
        do {
            raw = try JSONDecoder().decode(Raw.self, from: data)
        } catch {
            throw JarelaError.decoding("stream frame: \(error.localizedDescription)")
        }
        return raw.chunk
    }

    private struct Raw: Decodable {
        var type: String?
        var phase: String?
        var label: String?
        var delta: String?
        var id: String?
        var name: String?
        var arguments: JSONValue?
        var result: JSONValue?
        var status: String?
        var text: String?
        var message: String?
        var code: String?
        var credentialID: String?
        var provider: String?
        var messageID: String?
        var modelID: String?
        var usage: Usage?
        var toolEvents: [Raw]?

        struct Usage: Decodable {
            var inputTokens: Int?
            var outputTokens: Int?
            enum CodingKeys: String, CodingKey {
                case inputTokens = "input_tokens"
                case outputTokens = "output_tokens"
            }
        }

        enum CodingKeys: String, CodingKey {
            case type, phase, label, delta, id, name, arguments, result, status, text, message, code, provider, usage
            case credentialID = "credential_id"
            case messageID = "message_id"
            case modelID = "model_id"
            case toolEvents = "tool_events"
        }

        var chunk: StreamChunk {
            switch type ?? "" {
            case "status":
                return .status(phase: phase ?? "", label: label ?? "")
            case "text_delta":
                return .textDelta(delta ?? "")
            case "thinking_delta":
                return .thinkingDelta(delta ?? "")
            case "tool_call":
                return .toolCall(id: id ?? "", name: name ?? "", arguments: arguments ?? .null)
            case "tool_result":
                return .toolResult(id: id ?? "", name: name ?? "", result: result ?? .null, status: status)
            case "tool_progress":
                return .toolProgress(id: id ?? "", name: name ?? "", text: text ?? "")
            case "reset_text":
                return .resetText
            case "stream_snapshot":
                return .snapshot(StreamSnapshot(
                    text: text ?? "",
                    toolEvents: (toolEvents ?? []).map(\.chunk),
                    message: message ?? ""
                ))
            case "done":
                return .done(DoneInfo(
                    messageID: messageID,
                    usage: usage.map { DoneInfo.Usage(inputTokens: $0.inputTokens, outputTokens: $0.outputTokens) },
                    provider: provider,
                    modelID: modelID
                ))
            case "error":
                return .error(StreamErrorInfo(
                    message: message ?? "The run failed.",
                    code: code ?? "unknown",
                    credentialID: credentialID,
                    provider: provider
                ))
            case let other:
                return .unknown(type: other)
            }
        }
    }
}
