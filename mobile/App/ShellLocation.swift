import CoreLocation
import Foundation
import JarelaKit

/// Backs the page's `navigator.geolocation` with CoreLocation (foreground, "when in use").
/// The page keeps the policy: it asks only after the user turned sharing on, and it posts the fix to
/// `/api/v1/profile/location` itself. This class only answers requests; it never talks to the server.
@MainActor
final class ShellLocation: NSObject, CLLocationManagerDelegate {
    /// JavaScript to run in the page: a result or an error for a request id.
    var deliver: ((String) -> Void)?

    private let manager = CLLocationManager()
    private var oneShots: Set<Int> = []
    private var watches: Set<Int> = []

    override init() {
        super.init()
        manager.delegate = self
    }

    func request(id: Int, watch: Bool, highAccuracy: Bool) {
        manager.desiredAccuracy = highAccuracy ? kCLLocationAccuracyBest : kCLLocationAccuracyHundredMeters
        if watch { watches.insert(id) } else { oneShots.insert(id) }
        switch manager.authorizationStatus {
        case .notDetermined:
            manager.requestWhenInUseAuthorization() // continues in locationManagerDidChangeAuthorization
        case .denied, .restricted:
            failAll(.permissionDenied, "Location is turned off for Jarela in Settings.")
        default:
            start()
        }
    }

    func clear(id: Int) {
        oneShots.remove(id)
        watches.remove(id)
        if watches.isEmpty { manager.stopUpdatingLocation() }
    }

    private func start() {
        if !watches.isEmpty { manager.startUpdatingLocation() }
        if !oneShots.isEmpty { manager.requestLocation() }
    }

    private func publish(latitude: Double, longitude: Double, accuracy: Double, timestampMs: Int64) {
        for id in oneShots.union(watches) {
            deliver?(ShellScript.geolocationResult(
                id: id, latitude: latitude, longitude: longitude, accuracy: accuracy, timestampMs: timestampMs
            ))
        }
        oneShots.removeAll()
        if watches.isEmpty { manager.stopUpdatingLocation() }
    }

    private func failAll(_ code: ShellScript.GeolocationErrorCode, _ message: String) {
        for id in oneShots.union(watches) { deliver?(ShellScript.geolocationError(id: id, code: code, message: message)) }
        oneShots.removeAll()
        watches.removeAll()
        manager.stopUpdatingLocation()
    }

    /// A failed fix is not the end of a watch: like a browser, report it and keep the watch registered so a
    /// later fix still arrives. `kCLErrorLocationUnknown` (no fix yet) is only reported to one-shot requests.
    private func failFix(_ message: String, transient: Bool) {
        for id in oneShots { deliver?(ShellScript.geolocationError(id: id, code: .positionUnavailable, message: message)) }
        oneShots.removeAll()
        if !transient {
            for id in watches { deliver?(ShellScript.geolocationError(id: id, code: .positionUnavailable, message: message)) }
        }
    }

    // MARK: CLLocationManagerDelegate (nonisolated: CoreLocation calls these on its own queue)

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            switch status {
            case .denied, .restricted: self.failAll(.permissionDenied, "Location is turned off for Jarela in Settings.")
            case .authorizedAlways, .authorizedWhenInUse: self.start()
            default: break
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let fix = locations.last, fix.horizontalAccuracy >= 0 else { return } // a negative accuracy is an invalid fix
        let latitude = fix.coordinate.latitude, longitude = fix.coordinate.longitude
        let accuracy = fix.horizontalAccuracy
        let timestampMs = Int64(fix.timestamp.timeIntervalSince1970 * 1000)
        Task { @MainActor in self.publish(latitude: latitude, longitude: longitude, accuracy: accuracy, timestampMs: timestampMs) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        let message = error.localizedDescription
        let code = (error as? CLError)?.code
        Task { @MainActor in
            if code == .denied {
                self.failAll(.permissionDenied, message)
            } else {
                self.failFix(message, transient: code == .locationUnknown)
            }
        }
    }
}
