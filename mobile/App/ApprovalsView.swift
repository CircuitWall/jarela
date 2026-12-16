import JarelaKit
import SwiftUI

struct ApprovalsView: View {
    @Environment(AppModel.self) private var model
    @State private var message: String?

    var body: some View {
        NavigationStack {
            Group {
                if model.pendingActions.isEmpty {
                    ContentUnavailableView("Nothing to approve", systemImage: "checkmark.shield",
                                           description: Text("Requests from your agents appear here."))
                } else {
                    List {
                        if let message { Text(message).font(.footnote).foregroundStyle(.red) }
                        ForEach(model.pendingActions) { row($0) }
                    }
                }
            }
            .navigationTitle("Approvals")
            .refreshable { await model.refreshApprovals(notify: false) }
        }
    }

    private func row(_ action: PendingAction) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(ApprovalPolicy.title(forKind: action.kind)).font(.headline)
            Text(model.agentName(action.agentID)).font(.caption).foregroundStyle(.secondary)
            let summary = ApprovalPolicy.summary(of: action)
            if !summary.isEmpty { Text(summary).font(.footnote) }
            switch ApprovalPolicy.capability(forKind: action.kind) {
            case .full:
                buttons(action, canApprove: true)
            case .denyOnly(let reason):
                Text(reason).font(.caption).foregroundStyle(.secondary)
                buttons(action, canApprove: false)
            case .hostOnly(let reason):
                Text(reason).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
    }

    private func buttons(_ action: PendingAction, canApprove: Bool) -> some View {
        HStack {
            if canApprove {
                Button("Approve") { Task { await run { try await model.approve(action) } } }
                    .buttonStyle(.borderedProminent)
            }
            Button("Deny", role: .destructive) { Task { await run { try await model.deny(action) } } }
                .buttonStyle(.bordered)
        }
    }

    private func run(_ operation: () async throws -> Void) async {
        message = nil
        do { try await operation() } catch {
            message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}
