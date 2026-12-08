import UIKit
import UserNotifications

/// Battery alerts: the server sends a notification when the frame's battery is
/// low, and again if the frame then stays offline. The phone only has to hand
/// the server its push token.
extension AppModel {
    /// Builds installed from Xcode use Apple's test push service.
    private static var sandbox: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    func setAlerts(_ on: Bool) async {
        alertsMessage = nil
        guard on else {
            alertsOn = false
            forgetPushDevice()
            return
        }
        let granted = (try? await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound])) ?? false
        guard granted else {
            alertsOn = false
            alertsMessage = "Notifications are turned off for Photoframe. Allow them in the iPhone's Settings."
            return
        }
        alertsOn = true
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// Called at launch and after sign-in: the token can change, so ask again.
    func resumeAlerts() {
        guard alertsOn, isSignedIn else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func pushTokenReceived(_ token: String) async {
        UserDefaults.standard.set(token, forKey: AppModel.pushTokenKey)
        guard alertsOn, let api else { return }
        do {
            let result = try await api.registerPush(token: token, sandbox: AppModel.sandbox)
            alertsMessage = result.configured ? nil : "The server is not set up to send alerts yet."
        } catch {
            alertsMessage = "Could not turn on alerts: \(error.localizedDescription)"
        }
    }

    func pushRegistrationFailed(_ error: Error) {
        guard alertsOn else { return }
        alertsMessage = "Could not turn on alerts: \(error.localizedDescription)"
    }

    /// Stops alerts to this phone. Best effort: the server also drops tokens Apple rejects.
    func forgetPushDevice() {
        guard let api, let token = UserDefaults.standard.string(forKey: AppModel.pushTokenKey) else { return }
        Task { try? await api.unregisterPush(token: token) }
    }

    func sendTestAlert() async {
        guard let api else { return }
        do {
            let result = try await api.sendTestPush()
            if !result.configured {
                alertsMessage = "The server is not set up to send alerts yet."
            } else if let reason = result.refused, (result.sent ?? 0) == 0 {
                alertsMessage = "Apple refused the alert (\(reason)). Try again in a few minutes."
            } else if (result.sent ?? 0) == 0 {
                alertsMessage = "The server has no phone to send to. Turn alerts off and on again."
            } else {
                alertsMessage = "Test alert sent."
            }
        } catch {
            alertsMessage = error.localizedDescription
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in await AppModel.current?.pushTokenReceived(hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in AppModel.current?.pushRegistrationFailed(error) }
    }

    /// Show the alert even when the app is open.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification)
        async -> UNNotificationPresentationOptions { [.banner, .sound] }
}
