import Foundation

/// One dispatched Server-Sent Event.
public struct SSEEvent: Equatable, Sendable {
    /// The `event:` field, `"message"` when absent.
    public var event: String
    /// All `data:` lines joined with `"\n"`.
    public var data: String
    /// The last event ID seen on this stream so far (it persists across events).
    public var id: String?

    public init(event: String = "message", data: String, id: String? = nil) {
        self.event = event
        self.data = data
        self.id = id
    }
}

/// Incremental parser for `text/event-stream`, following the WHATWG rules.
///
/// It works on raw bytes on purpose. `URLSession.AsyncBytes.lines` drops empty
/// lines, and the blank line is exactly what dispatches an event.
public struct SSEParser: Sendable {
    public private(set) var lastEventID: String?
    public private(set) var retryMilliseconds: Int?

    private var line: [UInt8] = []
    private var previousWasCR = false
    private var atStreamStart = true
    private var dataLines: [String] = []
    private var eventType = ""

    public init() {}

    /// Feeds raw bytes (split anywhere) and returns the events they completed.
    public mutating func feed(_ bytes: some Sequence<UInt8>) -> [SSEEvent] {
        var events: [SSEEvent] = []
        for byte in bytes {
            switch byte {
            case 0x0A: // LF
                if previousWasCR {
                    previousWasCR = false // the LF of a CRLF pair
                } else if let event = endLine() {
                    events.append(event)
                }
            case 0x0D: // CR
                previousWasCR = true
                if let event = endLine() {
                    events.append(event)
                }
            default:
                previousWasCR = false
                line.append(byte)
            }
        }
        return events
    }

    private mutating func endLine() -> SSEEvent? {
        defer { line.removeAll(keepingCapacity: true) }
        var text = String(decoding: line, as: UTF8.self)
        if atStreamStart {
            atStreamStart = false
            if text.hasPrefix("\u{FEFF}") { text.removeFirst() }
        }
        if text.isEmpty { return dispatch() }
        if text.hasPrefix(":") { return nil }

        let field: String
        var value: String
        if let colon = text.firstIndex(of: ":") {
            field = String(text[..<colon])
            value = String(text[text.index(after: colon)...])
            if value.hasPrefix(" ") { value.removeFirst() }
        } else {
            field = text
            value = ""
        }

        switch field {
        case "data":
            dataLines.append(value)
        case "event":
            eventType = value
        case "id":
            if !value.contains("\u{0}") { lastEventID = value.isEmpty ? nil : value }
        case "retry":
            if !value.isEmpty, value.allSatisfy({ $0.isASCII && $0.isNumber }), let ms = Int(value) {
                retryMilliseconds = ms
            }
        default:
            break
        }
        return nil
    }

    private mutating func dispatch() -> SSEEvent? {
        defer {
            dataLines.removeAll(keepingCapacity: true)
            eventType = ""
        }
        guard !dataLines.isEmpty else { return nil }
        return SSEEvent(
            event: eventType.isEmpty ? "message" : eventType,
            data: dataLines.joined(separator: "\n"),
            id: lastEventID
        )
    }
}
