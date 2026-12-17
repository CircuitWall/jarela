import Foundation
import JarelaKit
@preconcurrency import UserNotifications

/// Local notifications only. They work on a free developer account; remote push (APNs) does not (ADR-0154).
@MainActor
final class LocalNotifier: NSObject, UNUserNotificationCenterDelegate {
    /// A tap on a banner the web page raised (`new Notification`): hand the tag back to the page.
    var onOpenPage: ((String) -> Void)?
    private let center = UNUserNotificationCenter.current()

    override init() {
        super.init()
        center.delegate = self
    }

    /// What iOS allows right now, in the Web Notifications API's terms.
    func authorizationState() async -> NotificationPermission {
        switch await center.notificationSettings().authorizationStatus {
        case .authorized, .provisional, .ephemeral: .granted
        case .denied: .denied
        case .notDetermined: .notDetermined
        @unknown default: .notDetermined
        }
    }

    /// Shows the iOS prompt if it has not been answered yet (iOS asks at most once) and returns the result.
    func requestAuthorization() async -> NotificationPermission {
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
        return await authorizationState()
    }

    func post(_ note: LocalNotification) {
        let content = UNMutableNotificationContent()
        content.title = note.title
        content.body = note.body
        content.sound = .default
        if let tag = note.pageTag { content.userInfo = ["page_tag": tag] }
        // The same identifier replaces a banner instead of stacking a duplicate after a replay.
        center.add(UNNotificationRequest(identifier: note.id, content: content, trigger: nil))
    }

    /// The page closed its notification (`n.close()`); drop the banner too.
    func remove(id: String) {
        center.removeDeliveredNotifications(withIdentifiers: [id])
        center.removePendingNotificationRequests(withIdentifiers: [id])
    }

    // The app is in the foreground whenever these run (nothing is delivered while it is suspended).
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        guard let tag = response.notification.request.content.userInfo["page_tag"] as? String else { return }
        await MainActor.run { onOpenPage?(tag) }
    }
}
