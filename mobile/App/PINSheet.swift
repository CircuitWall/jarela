import JarelaKit
import SwiftUI

struct LockItem: Identifiable {
    let kind: LockKind
    var id: String { kind == .masterKey ? "master" : "screen" }
    init(_ kind: LockKind) { self.kind = kind }
}

/// Asks for the host's PIN. It is sent once and never stored.
struct PINSheet: View {
    let kind: LockKind
    let onSubmit: (String) async throws -> Void
    @State private var pin = ""
    @State private var message: String?
    @State private var working = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField("6-digit PIN", text: $pin)
                        .keyboardType(.numberPad)
                        .textContentType(.oneTimeCode)
                } footer: {
                    Text(kind == .masterKey
                         ? "Jarela on your Mac is locked. Enter its PIN to unlock it."
                         : "Jarela's screen lock is on. Enter the PIN to continue.")
                }
                if let message {
                    Section { Text(message).foregroundStyle(.red) }
                }
            }
            .navigationTitle(kind == .masterKey ? "Unlock Jarela" : "Screen locked")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Unlock") { Task { await submit() } }
                        .disabled(pin.count != 6 || working)
                }
            }
        }
        .interactiveDismissDisabled()
    }

    private func submit() async {
        working = true
        defer { working = false }
        do {
            try await onSubmit(pin)
        } catch {
            pin = ""
            message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}
