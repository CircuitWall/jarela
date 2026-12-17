import JarelaKit
import SwiftUI

/// The web UI is the whole app. The only native view is a status page while there is nothing to show:
/// no server address yet, a failed connection check, or a page that did not load.
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        content
            // Status-bar text stays readable against the page's own theme, like the PWA's manifest does.
            .preferredColorScheme(model.shell.pageIsDark.map { $0 ? .dark : .light })
    }

    @ViewBuilder private var content: some View {
        if model.client == nil {
            ConnectionStatusView(
                title: title,
                message: message,
                busy: model.connection == .checking,
                retry: { Task { await model.retry() } }
            )
        } else {
            WebShellView(shell: model.shell)
                .ignoresSafeArea() // the web app sets viewport-fit=cover and handles the insets itself
                .overlay {
                    if let error = model.shell.loadError, !model.shell.isReady {
                        ConnectionStatusView(
                            title: "Could not load Jarela", message: error, busy: false,
                            retry: { model.shell.reload() }
                        )
                    }
                }
        }
    }

    private var title: String {
        switch model.connection {
        case .unconfigured: "Set your server address"
        case .checking: "Connecting…"
        case .connected, .failed: "Not connected"
        }
    }

    private var message: String {
        switch model.connection {
        case .unconfigured:
            "Open the iOS Settings app, choose Jarela, and enter the address your Jarela server prints (for example https://your-mac.your-tailnet.ts.net). The iOS Simulator can use http://localhost:8000."
        case .checking:
            ""
        case .connected:
            ""
        case .failed(let error):
            error.errorDescription ?? "The server did not answer."
        }
    }
}

struct ConnectionStatusView: View {
    let title: String
    let message: String
    let busy: Bool
    let retry: () -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        ContentUnavailableView {
            Label {
                Text(title)
            } icon: {
                Image("JarelaMark").resizable().frame(width: 72, height: 72)
                    .clipShape(RoundedRectangle(cornerRadius: 16))
            }
        } description: {
            Text(message)
        } actions: {
            if busy {
                ProgressView()
            } else {
                Button("Open iOS Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                .buttonStyle(.borderedProminent)
                Button("Try again", action: retry)
            }
        }
        .background(Color(.systemBackground))
    }
}
