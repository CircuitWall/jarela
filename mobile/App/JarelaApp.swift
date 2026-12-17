import SwiftUI

@main
struct JarelaApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .onChange(of: scenePhase, initial: true) { _, phase in
                    // Foreground only: approval polling stops with the app (ADR-0154). Becoming active also
                    // re-reads the address, so coming back from iOS Settings connects without a restart.
                    if phase == .active {
                        model.sceneBecameActive()
                        Task { await model.syncAddress() }
                        model.startForeground()
                    } else {
                        model.stopForeground()
                        if phase == .background { model.sceneBecameBackground() }
                    }
                }
        }
    }
}
