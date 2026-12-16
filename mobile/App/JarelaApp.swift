import SwiftUI

@main
struct JarelaApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .task { await model.bootstrap() }
                .onChange(of: scenePhase) { _, phase in
                    // Foreground only: the event stream and approval polling stop with the app (ADR-0154).
                    if phase == .active { model.startForeground() } else { model.stopForeground() }
                }
        }
    }
}
