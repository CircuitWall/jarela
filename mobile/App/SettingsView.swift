import JarelaKit
import SwiftUI

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var address = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        Image("JarelaMark").resizable().frame(width: 44, height: 44)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                        Text("Jarela").font(.title3.bold())
                    }
                }
                Section {
                    TextField("https://your-mac.your-tailnet.ts.net", text: $address)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .submitLabel(.go)
                        .onSubmit { Task { await model.connect(to: address) } }
                    Button("Save and test connection") { Task { await model.connect(to: address) } }
                        .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("Server address")
                } footer: {
                    Text("The address `tailscale serve` prints on the Mac running Jarela. Tailscale must be connected on this phone, and its identity must be on Jarela's access list (Profile panel on the Mac).")
                }

                Section("Status") {
                    statusRow
                }

                Section {
                    Text("Notifications appear while the app is open. Without a paid Apple developer account iOS cannot deliver push notifications to a sideloaded app, so closed-app alerts are not available yet.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Settings")
            .onAppear { address = model.serverAddress }
        }
    }

    @ViewBuilder
    private var statusRow: some View {
        switch model.connection {
        case .unconfigured:
            Label("Not connected", systemImage: "circle.dashed").foregroundStyle(.secondary)
        case .checking:
            HStack { ProgressView(); Text("Checking…").padding(.leading, 8) }
        case .connected:
            Label("Connected", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        case .failed(let error):
            VStack(alignment: .leading, spacing: 4) {
                Label("Not connected", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                Text(error.errorDescription ?? "Unknown error").font(.footnote)
            }
        }
    }
}
