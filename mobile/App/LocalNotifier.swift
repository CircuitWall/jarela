import Foundation
import JarelaKit
@preconcurrency import UserNotifications

/// Local notifications only. They work on a free developer account; remote push (APNs) does not (ADR-0154).
@MainActor
final class LocalNotifier: NSObject, UNUserNotificationCenterDelegate {
    var onOpen: ((String) -> Void)?
    private let center = UNUserNotificationCenter.current()

    override init() {
        super.init()
        center.delegate = self
    }

    func requestAuthorization() async {
        _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
    }

    func post(_ note: LocalNotification) {
        let content = UNMutableNotificationContent()
        content.title = note.title
        content.body = note.body
        content.sound = .default
        if let threadID = note.threadID { content.userInfo = ["thread_id": threadID] }
        // The same identifier replaces a banner instead of stacking a duplicate after a reconnect replay.
        center.add(UNNotificationRequest(identifier: note.id, content: content, trigger: nil))
    }

    // The app is in the foreground whenever these run, and the planner already stayed quiet for the open conversation.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        guard let threadID = response.notification.request.content.userInfo["thread_id"] as? String else { return }
        await MainActor.run { onOpen?(threadID) }
    }
}
