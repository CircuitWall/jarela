import Foundation
@testable import JarelaKit

enum MockHTTPResult {
    case fixture(String)
    case status(Int, String)
    case raw(Int, String, contentType: String)
    case failure(any Error)
}

/// Answers each request from a closure and records it.
final class MockHTTPTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [URLRequest] = []
    private let handler: @Sendable (URLRequest) -> MockHTTPResult

    init(_ handler: @escaping @Sendable (URLRequest) -> MockHTTPResult) { self.handler = handler }

    var requests: [URLRequest] { lock.withLock { recorded } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { recorded.append(request) }
        switch handler(request) {
        case .fixture(let name):
            let rest = Fixtures.rest(name)
            return (rest.body, response(request, rest.status, rest.contentType, extra: rest.headers))
        case .status(let code, let body):
            return (Data(body.utf8), response(request, code, "application/json"))
        case .raw(let code, let body, let contentType):
            return (Data(body.utf8), response(request, code, contentType))
        case .failure(let error):
            throw error
        }
    }

    private func response(_ request: URLRequest, _ status: Int, _ contentType: String, extra: [String: String] = [:]) -> HTTPURLResponse {
        HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": contentType].merging(extra) { $1 })!
    }
}
