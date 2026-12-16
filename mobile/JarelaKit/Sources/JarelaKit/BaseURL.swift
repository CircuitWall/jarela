import Foundation

/// Turns what the user typed in Settings into the server's origin.
public enum BaseURL {
    /// Accepts `https://mac.tail1234.ts.net`, a bare host, or `localhost:4312`.
    /// A bare host gets `https://`, except loopback and IP literals, which get
    /// `http://` (the local dev server and the iOS Simulator speak plain HTTP).
    /// Any path, query or fragment is dropped: the API always lives under `/api/v1`.
    public static func normalize(_ input: String) throws -> URL {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw JarelaError.invalidBaseURL("Enter the address of your Jarela server.") }
        guard !trimmed.contains(where: \.isWhitespace) else {
            throw JarelaError.invalidBaseURL("The address must not contain spaces.")
        }

        let lower = trimmed.lowercased()
        let withScheme: String
        if lower.hasPrefix("https://") || lower.hasPrefix("http://") {
            withScheme = trimmed
        } else if trimmed.contains("://") {
            throw JarelaError.invalidBaseURL("Only http:// and https:// addresses are supported.")
        } else {
            let host = trimmed.split(separator: "/").first.map(String.init) ?? trimmed
            let hostOnly = host.split(separator: ":").first.map(String.init) ?? host
            withScheme = (isLocal(hostOnly) ? "http://" : "https://") + trimmed
        }

        guard let parsed = URLComponents(string: withScheme), let host = parsed.host, !host.isEmpty,
              let scheme = parsed.scheme?.lowercased() else {
            throw JarelaError.invalidBaseURL("That does not look like a server address.")
        }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host.lowercased()
        origin.port = parsed.port
        guard let url = origin.url else { throw JarelaError.invalidBaseURL("That does not look like a server address.") }
        return url
    }

    private static func isLocal(_ host: String) -> Bool {
        let lower = host.lowercased()
        if lower == "localhost" { return true }
        let parts = lower.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 4 && parts.allSatisfy { Int($0).map { (0...255).contains($0) } ?? false }
    }
}
