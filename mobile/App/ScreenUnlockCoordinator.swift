import Foundation
import JarelaKit
import Security
import UIKit

/// Face ID unlock of Jarela's idle screen lock (ADR-0155). Native only: the web page has no way to read the
/// credential or trigger an unlock. Every decision (when to prompt, when to forget) is `ScreenUnlockPlanner`
/// in JarelaKit; this class binds it to the Keychain, the system alerts and the polling loop.
@MainActor
final class ScreenUnlockCoordinator {
    /// Same key as `Settings.bundle/Root.plist`: the "Unlock with Face ID" toggle in iOS Settings.
    static let settingKey = "jarela.faceIDUnlock"
    /// `GET /security/state` is a passive read: it does not reset the server's idle timer.
    private static let pollInterval: Duration = .seconds(10)

    /// Asked for when it is time to clear the page's lock overlay at once.
    var reloadPage: () -> Void = {}
    /// The web page has loaded; there is nothing to unlock before that.
    var isPageReady: () -> Bool = { false }

    private var client: JarelaClient?
    private var store: DeviceCredentialStore?
    private var planner = ScreenUnlockPlanner()
    private var pollTask: Task<Void, Never>?
    private var reconciling = false
    private var wentToBackground = false

    // MARK: Connection

    func connect(client: JarelaClient, serverAddress: String) {
        self.client = client
        store = DeviceCredentialStore(account: serverAddress)
    }

    func disconnect() {
        stopPolling()
        client = nil
        store = nil
    }

    // MARK: Scene

    func sceneBecameBackground() { wentToBackground = true }

    /// A real return from the background lets a cancelled engagement prompt once more. A system sheet (Face ID
    /// itself) never reaches `.background`, so it cannot loop the prompt.
    func sceneBecameActive() {
        guard wentToBackground else { return }
        wentToBackground = false
        planner.appBecameActive()
    }

    // MARK: Enrolment

    /// Brings the Keychain in line with the toggle in iOS Settings. Runs whenever the app becomes active.
    func reconcile() async {
        guard let client, let store, !reconciling else { return }
        reconciling = true
        defer { reconciling = false }
        let wanted = UserDefaults.standard.bool(forKey: Self.settingKey)
        let present = store.exists()
        if wanted && !present {
            await enrol(client: client, store: store)
        } else if !wanted && present {
            // The server record stays until it is revoked on the Mac (mobile/README.md).
            store.delete()
        }
    }

    private func enrol(client: JarelaClient, store: DeviceCredentialStore) async {
        guard DeviceCredentialStore.biometryAvailable() else {
            await fail("Set up Face ID or Touch ID in iOS Settings first, then turn this on again.")
            return
        }
        guard let pin = await askForPIN() else {
            setSetting(false) // the user declined
            return
        }
        // The PIN lives only in this scope: it goes into the request body and is dropped.
        guard let secret = DeviceSecret.generate(randomBytes: Self.randomBytes) else {
            await fail("This phone could not generate a secure key.")
            return
        }
        do {
            let deviceID = try await client.enrolDevice(pin: pin, label: UIDevice.current.name, secret: secret)
            do {
                try store.save(DeviceCredential(deviceID: deviceID, secret: secret))
            } catch {
                await fail("\(error.localizedDescription) Jarela on the Mac still lists this phone; remove it there (mobile/README.md).")
            }
        } catch {
            await fail((error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
        }
    }

    private static func randomBytes(_ count: Int) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else { return [] }
        return bytes
    }

    // MARK: Unlock

    func startPolling() {
        guard pollTask == nil, client != nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollOnce()
                try? await Task.sleep(for: Self.pollInterval)
            }
        }
    }

    func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
    }

    private func pollOnce() async {
        guard let client, let store, isPageReady(), store.exists() else { return }
        guard let state = try? await client.securityState() else { return } // offline or locked: try again next tick
        guard planner.shouldPrompt(state: state, enrolled: true) else { return }
        // Unstructured on purpose: leaving the foreground cancels the poll loop, which must not cancel a
        // Face ID read or the request that follows it.
        await Task { await self.attemptUnlock(client: client, store: store) }.value
    }

    private func attemptUnlock(client: JarelaClient, store: DeviceCredentialStore) async {
        let result: ScreenUnlockPlanner.PromptResult
        switch await store.read() {
        case .cancelled, .failed:
            result = .cancelled
        case .missing:
            result = .failed(.invalidDevice) // gone or invalidated by a changed face: it can never work again
        case .credential(let credential):
            do {
                try await client.deviceUnlock(deviceID: credential.deviceID, secret: credential.secret)
                result = .unlocked
            } catch {
                result = .failed((error as? JarelaError) ?? .transport(error.localizedDescription))
            }
        }
        if planner.finishPrompt(result) == .forgetCredential {
            store.delete()
            setSetting(false)
            stopPolling()
        }
        if result == .unlocked { reloadPage() } // clears the web lock overlay now, not at its next 30 s poll
    }

    // MARK: Alerts

    private func setSetting(_ on: Bool) {
        UserDefaults.standard.set(on, forKey: Self.settingKey)
    }

    /// Writes the toggle back to off and tells the user why.
    private func fail(_ message: String) async {
        setSetting(false)
        await present(title: "Face ID unlock is off", message: message)
    }

    private func askForPIN() async -> String? {
        await withCheckedContinuation { continuation in
            let alert = UIAlertController(
                title: "Enable Face ID unlock",
                message: "Type your Jarela PIN once. It is not stored on this phone.",
                preferredStyle: .alert
            )
            alert.addTextField { field in
                field.placeholder = "PIN"
                field.isSecureTextEntry = true
                field.keyboardType = .numberPad
                field.autocorrectionType = .no
            }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in continuation.resume(returning: nil) })
            alert.addAction(UIAlertAction(title: "Enable", style: .default) { [weak alert] _ in
                continuation.resume(returning: alert?.textFields?.first?.text)
            })
            if !show(alert) { continuation.resume(returning: nil) }
        }
    }

    private func present(title: String, message: String) async {
        await withCheckedContinuation { continuation in
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in continuation.resume() })
            if !show(alert) { continuation.resume() }
        }
    }

    private func show(_ alert: UIAlertController) -> Bool {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        var top = scene?.keyWindow?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        guard let top else { return false }
        top.present(alert, animated: true)
        return true
    }
}
