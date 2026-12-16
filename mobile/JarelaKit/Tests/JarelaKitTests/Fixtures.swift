import Foundation
@testable import JarelaKit

/// Loads the wire fixtures captured from the real route handlers by
/// mobile/scripts/capture-fixtures.test.ts. Nothing in Fixtures/ is hand-written.
enum Fixtures {
    struct Rest {
        let status: Int
        let contentType: String
        let body: Data
    }

    static func url(_ name: String) -> URL {
        Bundle.module.resourceURL!.appendingPathComponent("Fixtures").appendingPathComponent(name)
    }

    static func data(_ name: String) -> Data {
        try! Data(contentsOf: url(name))
    }

    static func text(_ name: String) -> String {
        String(decoding: data(name), as: UTF8.self)
    }

    /// A captured REST response: `{ status, content_type, body }`.
    static func rest(_ name: String) -> Rest {
        let object = try! JSONSerialization.jsonObject(with: data("\(name).json")) as! [String: Any]
        let contentType = object["content_type"] as! String
        let raw = object["body"]!
        let body: Data
        if contentType.contains("json") {
            body = try! JSONSerialization.data(withJSONObject: raw, options: [.fragmentsAllowed])
        } else {
            body = Data((raw as! String).utf8)
        }
        return Rest(status: object["status"] as! Int, contentType: contentType, body: body)
    }

    /// The events of a captured SSE stream, in order.
    static func sseEvents(_ name: String) -> [SSEEvent] {
        var parser = SSEParser()
        return parser.feed(data(name))
    }
}
