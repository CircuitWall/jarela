import Foundation
import Testing
@testable import JarelaKit

private func decode<T: Decodable>(_ type: T.Type, fixture: String) throws -> T {
    try JSONDecoder().decode(type, from: Fixtures.rest(fixture).body)
}

@Suite("Models decode the captured payloads")
struct ModelsTests {
    @Test func agents() throws {
        let agents = try decode([Agent].self, fixture: "agents-list")
        #expect(agents.map(\.id) == ["assistant", "researcher"])
        #expect(agents[0].name == "Assistant")
        #expect(agents[1].name == "Researcher")
    }

    // The captured approvals carry a payload, a status and timestamps; the model reads only what an alert needs,
    // so a payload that holds a secret (set_provider_key) is never decoded at all.
    @Test func pendingActionsDecodeOnlyWhatAnAlertNeeds() throws {
        let actions = try decode([PendingAction].self, fixture: "pending-actions")
        #expect(Set(actions.map(\.kind)) == ["ask_choice", "execute_skill", "update_agent"])
        let rename = try #require(actions.first { $0.kind == "update_agent" })
        #expect(rename.reason == "Rename the agent.")
        #expect(rename.agentID == "assistant")
        #expect(!rename.id.isEmpty)
        let noReason = actions.filter { $0.reason == nil }
        #expect(noReason.count < actions.count)
    }

    @Test func liveness() throws {
        let health = try decode(Liveness.self, fixture: "liveness")
        #expect(health.status == "ok")
        #expect(health.activeRuns == 0)
    }

    @Test func aLivenessBodyWithoutActivityStillDecodes() throws {
        let health = try JSONDecoder().decode(Liveness.self, from: Data(#"{"status":"ok"}"#.utf8))
        #expect(health.activeRuns == 0)
    }
}
