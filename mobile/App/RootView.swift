import JarelaKit
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        TabView {
            AgentListView()
                .tabItem { Label("Agents", systemImage: "bubble.left.and.bubble.right") }
            ApprovalsView()
                .tabItem { Label("Approvals", systemImage: "checkmark.shield") }
                .badge(model.pendingActions.count)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .sheet(item: Binding(get: { model.lock.map(LockItem.init) }, set: { _ in })) { item in
            PINSheet(kind: item.kind) { pin in try await model.unlock(pin: pin) }
        }
    }
}
