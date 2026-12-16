import Foundation
import Testing
@testable import JarelaKit

private func parse(_ text: String) -> [SSEEvent] {
    var parser = SSEParser()
    return parser.feed(Array(text.utf8))
}

@Suite("SSEParser")
struct SSEParserTests {
    @Test func dispatchesAnEventOnTheBlankLine() {
        #expect(parse("data: hello\n\n") == [SSEEvent(data: "hello")])
    }

    @Test func doesNotDispatchBeforeTheBlankLine() {
        #expect(parse("data: hello\n").isEmpty)
    }

    @Test func joinsMultipleDataLinesWithNewlines() {
        #expect(parse("data: one\ndata: two\ndata:three\n\n") == [SSEEvent(data: "one\ntwo\nthree")])
    }

    @Test func ignoresCommentsAndHeartbeats() {
        #expect(parse(": heartbeat\n\n").isEmpty)
        #expect(parse(": hi\ndata: x\n\n") == [SSEEvent(data: "x")])
    }

    @Test func stripsExactlyOneLeadingSpaceFromTheValue() {
        #expect(parse("data:  two spaces\n\n") == [SSEEvent(data: " two spaces")])
        #expect(parse("data:none\n\n") == [SSEEvent(data: "none")])
    }

    @Test func readsIdAndEventFields() {
        let events = parse("id: run-1:7\nevent: tick\ndata: x\n\n")
        #expect(events == [SSEEvent(event: "tick", data: "x", id: "run-1:7")])
    }

    @Test func idPersistsAcrossEventsUntilReplaced() {
        let events = parse("id: a\ndata: 1\n\ndata: 2\n\nid: b\ndata: 3\n\n")
        #expect(events.map(\.id) == ["a", "a", "b"])
    }

    @Test func anEmptyIdFieldResetsTheLastEventID() {
        var parser = SSEParser()
        _ = parser.feed(Array("id: a\ndata: 1\n\n".utf8))
        let events = parser.feed(Array("id:\ndata: 2\n\n".utf8))
        #expect(events == [SSEEvent(data: "2", id: nil)])
        #expect(parser.lastEventID == nil)
    }

    @Test func anIdContainingNULIsIgnored() {
        let events = parse("id: a\u{0}b\ndata: x\n\n")
        #expect(events == [SSEEvent(data: "x", id: nil)])
    }

    @Test func aBlankLineWithoutDataDispatchesNothingButKeepsTheId() {
        var parser = SSEParser()
        #expect(parser.feed(Array("id: a\n\n".utf8)).isEmpty)
        #expect(parser.lastEventID == "a")
        #expect(parser.feed(Array("data: x\n\n".utf8)) == [SSEEvent(data: "x", id: "a")])
    }

    @Test func eventTypeResetsAfterEachDispatch() {
        let events = parse("event: a\ndata: 1\n\ndata: 2\n\n")
        #expect(events.map(\.event) == ["a", "message"])
    }

    @Test func handlesCRLFAndBareCRLineEndings() {
        #expect(parse("data: a\r\n\r\ndata: b\r\rdata: c\n\n").map(\.data) == ["a", "b", "c"])
    }

    @Test func aLineWithoutColonIsAFieldWithAnEmptyValue() {
        // "data" with no colon appends an empty data line.
        #expect(parse("data\ndata\n\n") == [SSEEvent(data: "\n")])
    }

    @Test func parsesRetry() {
        var parser = SSEParser()
        _ = parser.feed(Array("retry: 2500\n\n".utf8))
        #expect(parser.retryMilliseconds == 2500)
        _ = parser.feed(Array("retry: soon\n\n".utf8))
        #expect(parser.retryMilliseconds == 2500)
    }

    @Test func stripsAByteOrderMarkAtTheStartOfTheStream() {
        #expect(parse("\u{FEFF}data: x\n\n") == [SSEEvent(data: "x")])
    }

    @Test func survivesAnySplitOfTheInput() {
        let text = "id: r:1\ndata: {\"delta\":\"é°C\"}\n\n: ping\n\nid: r:2\ndata: b\r\n\r\n"
        let bytes = Array(text.utf8)
        let whole = parse(text)
        #expect(whole.count == 2)
        for size in 1...bytes.count {
            var parser = SSEParser()
            var events: [SSEEvent] = []
            var index = 0
            while index < bytes.count {
                events += parser.feed(bytes[index..<min(index + size, bytes.count)])
                index += size
            }
            #expect(events == whole, "chunk size \(size)")
        }
    }

    @Test func aCRLFSplitAcrossChunksIsOneLineEnding() {
        var parser = SSEParser()
        var events = parser.feed(Array("data: a\r".utf8))
        events += parser.feed(Array("\n\r\n".utf8))
        #expect(events == [SSEEvent(data: "a")])
    }

    @Test func incompleteTrailingEventIsDiscarded() {
        #expect(parse("data: a\n\ndata: unfinished").map(\.data) == ["a"])
    }
}
