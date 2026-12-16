import JarelaKit
import SwiftUI

struct AgentListView: View {
    @Environment(AppModel.self) private var model
    @State private var path: [Agent] = []

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                if model.agents.isEmpty {
                    ContentUnavailableView {
                        Label {
                            Text(emptyTitle)
                        } icon: {
                            Image("JarelaMark").resizable().frame(width: 72, height: 72)
                                .clipShape(RoundedRectangle(cornerRadius: 16))
                        }
                    } description: {
                        Text(emptyDetail)
                    }
                } else {
                    List(model.agents) { agent in
                        NavigationLink(value: agent) { row(agent) }
                    }
                }
            }
            .navigationTitle("Agents")
            .navigationDestination(for: Agent.self) { ChatView(agent: $0) }
            .refreshable { await model.refresh() }
            .onChange(of: model.openAgentID) { _, id in
                guard let id, let agent = model.agents.first(where: { $0.id == id }) else { return }
                path = [agent]
                model.openAgentID = nil
            }
        }
    }

    private var emptyTitle: String {
        model.connection == .connected ? "No agents" : "Not connected"
    }

    private var emptyDetail: String {
        if case .failed(let error) = model.connection { return error.errorDescription ?? "" }
        return model.connection == .connected
            ? "Create an agent in the Jarela web app."
            : "Set your Jarela server address in Settings."
    }

    private func row(_ agent: Agent) -> some View {
        HStack(spacing: 12) {
            Text(agent.icon ?? "💬").font(.title2)
            VStack(alignment: .leading, spacing: 2) {
                Text(agent.name).font(.headline)
                if let thread = model.threadsByAgent[agent.id] {
                    Text(subtitle(thread)).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func subtitle(_ thread: ThreadSummary) -> String {
        let count = "\(thread.messageCount) message\(thread.messageCount == 1 ? "" : "s")"
        guard let updated = thread.updatedAt else { return count }
        return "\(count), \(updated.formatted(.relative(presentation: .named)))"
    }
}
