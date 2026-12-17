import Foundation
@testable import JarelaKit

/// Loads the wire fixtures captured from the real route handlers by
/// mobile/scripts/capture-fixtures.test.ts. Nothing in Fixtures/ is hand-written.
enum Fixtures {
    struct Rest {
        let status: Int
        let contentType: String
        let headers: [String: String]
        let body: Data
    }

    static func url(_ name: String) -> URL {
        Bundle.module.resourceURL!.appendingPathComponent("Fixtures").appendingPathComponent(name)
    }

    static func data(_ name: String) -> Data {
        try! Data(contentsOf: url(name))
    }

    /// A captured REST response: `{ status, content_type, headers?, body }`.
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
        let headers = object["headers"] as? [String: String] ?? [:]
        return Rest(status: object["status"] as! Int, contentType: contentType, headers: headers, body: body)
    }
}
