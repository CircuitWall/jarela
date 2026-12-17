import Foundation
import JarelaKit
import LocalAuthentication
import Security

/// The one secret this app stores (ADR-0155): the device credential that can clear Jarela's idle screen lock.
///
/// A generic-password Keychain item, one per server (account = the normalised server URL), with
/// `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` and a `SecAccessControl` of `.biometryCurrentSet`:
/// every read shows Face ID, there is no passcode fallback, it never syncs or restores from a backup, and
/// adding a face invalidates it (the user enrols again, which is intended). No entitlement is involved: the
/// item lives in the app's default access group, so this is free-account safe (unverified under an AltStore
/// re-sign, see mobile/README.md).
///
/// Never set `kSecAttrSynchronizable`, never widen the access control, never expose this to the web view.
struct DeviceCredentialStore: Sendable {
    /// What a Face ID-gated read ended in. Cancelling is an outcome, not an error.
    enum ReadOutcome: Equatable, Sendable {
        case credential(DeviceCredential)
        /// The user cancelled, failed Face ID, or biometry is locked out. The item is still there.
        case cancelled
        /// No readable item: deleted, or invalidated because the enrolled faces or fingers changed.
        case missing
        /// Any other Keychain failure (an `OSStatus`). The item may still be there.
        case failed(OSStatus)
    }

    struct SaveError: Error, LocalizedError {
        let status: OSStatus
        var errorDescription: String? {
            "The Keychain refused to store the key (error \(status)). Check that Face ID or Touch ID is set up in iOS Settings."
        }
    }

    static let service = "jarela.screen-unlock"
    let account: String

    /// `account` is the normalised server URL string, so each server has its own credential.
    init(account: String) { self.account = account }

    /// Whether this phone can do Face ID or Touch ID at all. Checked before the PIN is asked for, so a phone that
    /// cannot hold the item never creates a server-side device record it cannot use.
    static func biometryAvailable() -> Bool {
        var error: NSError?
        return LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: account,
        ]
    }

    /// Whether a credential exists for this server. Never shows Face ID: it reads attributes only, with
    /// interaction forbidden. "Needs authentication" counts as present.
    func exists() -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        var query = baseQuery
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationContext as String] = context
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    /// Replaces any existing item. Creating an item does not show Face ID.
    func save(_ credential: DeviceCredential) throws {
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, .biometryCurrentSet, &accessError
        ) else {
            throw SaveError(status: errSecParam)
        }
        let data = try JSONEncoder().encode(credential)
        delete()
        var attributes = baseQuery
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessControl as String] = access
        let status = SecItemAdd(attributes as CFDictionary, nil)
        guard status == errSecSuccess else { throw SaveError(status: status) }
    }

    /// Reads the credential. This shows the system Face ID prompt and blocks until it ends, so it runs off the
    /// main thread.
    func read(reason: String = "Unlock Jarela") async -> ReadOutcome {
        let query = baseQuery
        return await Task.detached(priority: .userInitiated) {
            let context = LAContext()
            context.localizedReason = reason
            var query = query
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            query[kSecUseAuthenticationContext as String] = context
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            switch status {
            case errSecSuccess:
                guard let data = result as? Data, let credential = try? JSONDecoder().decode(DeviceCredential.self, from: data) else {
                    return .missing
                }
                return .credential(credential)
            case errSecUserCanceled, errSecAuthFailed:
                return .cancelled
            case errSecItemNotFound:
                return .missing
            default:
                return .failed(status)
            }
        }.value
    }

    /// Removes the item. Needs no authentication.
    @discardableResult
    func delete() -> Bool {
        let status = SecItemDelete(baseQuery as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
