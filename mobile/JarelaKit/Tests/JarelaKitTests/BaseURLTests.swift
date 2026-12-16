import Foundation
import Testing
@testable import JarelaKit

@Suite("BaseURL normalisation")
struct BaseURLTests {
    @Test(arguments: [
        ("https://mac.tail1234.ts.net", "https://mac.tail1234.ts.net"),
        ("  https://mac.tail1234.ts.net/  ", "https://mac.tail1234.ts.net"),
        ("mac.tail1234.ts.net", "https://mac.tail1234.ts.net"),
        ("https://mac.tail1234.ts.net/api/v1/health?x=1#frag", "https://mac.tail1234.ts.net"),
        ("http://localhost:4312", "http://localhost:4312"),
        ("http://192.168.1.20:4312/", "http://192.168.1.20:4312"),
        ("localhost:4312", "http://localhost:4312"),
        ("127.0.0.1:4312", "http://127.0.0.1:4312"),
        ("HTTPS://Mac.Tail1234.ts.net:8443", "https://mac.tail1234.ts.net:8443"),
    ])
    func normalises(input: String, expected: String) throws {
        #expect(try BaseURL.normalize(input).absoluteString == expected)
    }

    @Test(arguments: ["", "   ", "ftp://host", "https://", "http://", "not a url with spaces"])
    func rejects(input: String) {
        #expect(throws: JarelaError.self) { try BaseURL.normalize(input) }
    }
}
