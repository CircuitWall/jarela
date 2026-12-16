import Foundation

public struct ToolActivity: Equatable, Sendable, Identifiable {
    public enum State: Equatable, Sendable { case running, finished }

    public var id: String
    public var name: String
    public var arguments: JSONValue?
    public var progress: [String] = []
    public var result: JSONValue?
    public var state: State = .running

    public init(id: String, name: String, arguments: JSONValue? = nil) {
        self.id = id
        self.name = name
        self.arguments = arguments
    }
}

/// What the screen shows for the reply that is being streamed. Pure: feed it
/// chunks, read the properties.
public struct ChatTurnState: Equatable, Sendable {
    public enum Outcome: Equatable, Sendable {
        case done
        case failed(StreamErrorInfo)
    }

    public private(set) var text = ""
    public private(set) var thinking = ""
    public private(set) var tools: [ToolActivity] = []
    public private(set) var statusLabel: String?
    public private(set) var recoveryNotice: String?
    public private(set) var outcome: Outcome?
    public private(set) var doneInfo: DoneInfo?

    public var isFinished: Bool { outcome != nil }

    public init() {}

    public mutating func apply(_ chunk: StreamChunk) {
        // The first terminal frame wins; a real failed run sends two `error` frames.
        guard outcome == nil else { return }
        switch chunk {
        case .status(_, let label):
            statusLabel = label
        case .textDelta(let delta):
            text += delta
        case .thinkingDelta(let delta):
            thinking += delta
        case .resetText:
            text = ""
        case .toolCall, .toolResult, .toolProgress:
            applyTool(chunk)
        case .snapshot(let snapshot):
            // Recovery: the snapshot is the full state so far, so it replaces
            // (never appends to) the live buffers. It does not finish the turn.
            text = snapshot.text
            tools = []
            for event in snapshot.toolEvents { applyTool(event) }
            recoveryNotice = snapshot.message.isEmpty ? nil : snapshot.message
        case .done(let info):
            doneInfo = info
            outcome = .done
        case .error(let info):
            outcome = .failed(info)
        case .unknown:
            break
        }
    }

    private mutating func applyTool(_ chunk: StreamChunk) {
        switch chunk {
        case .toolCall(let id, let name, let arguments):
            if let index = tools.firstIndex(where: { $0.id == id }) {
                tools[index].arguments = arguments
            } else {
                tools.append(ToolActivity(id: id, name: name, arguments: arguments))
            }
        case .toolProgress(let id, let name, let text):
            let index = toolIndex(id: id, name: name)
            tools[index].progress.append(text)
        case .toolResult(let id, let name, let result, _):
            let index = toolIndex(id: id, name: name)
            tools[index].result = result
            tools[index].state = .finished
        default:
            break
        }
    }

    private mutating func toolIndex(id: String, name: String) -> Int {
        if let index = tools.firstIndex(where: { $0.id == id }) { return index }
        tools.append(ToolActivity(id: id, name: name))
        return tools.count - 1
    }
}
