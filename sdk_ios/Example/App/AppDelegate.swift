import UIKit
import UserNotifications
import ZipLoggerChat

/// A small app with the chat in it: a button with a badge, somebody who signs in and out, and notifications.
/// The key and the address come from the environment (Scheme → Run → Arguments), so that no key is written in here.
@main final class AppDelegate: UIResponder, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    var window: UIWindow?
    private var before: UIViewController?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let environment = ProcessInfo.processInfo.environment
        if environment["ZL_FORGET"] == "1" { forget() }

        let options = ZipLoggerChatOptions()
        if let endpoint = environment["ZL_ENDPOINT"] { options.endpoint = endpoint }
        switch environment["ZL_LOOK"] {
        case "native": options.look = .native
        case "web": options.look = .web
        default: options.look = .auto
        }
        if environment["ZL_HEBREW"] == "1" { options.labels = hebrew }
        ZipLoggerChat.shared.start(apiKey: environment["ZL_KEY"] ?? "", options: options)

        UNUserNotificationCenter.current().delegate = self
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UINavigationController(rootViewController: HomeViewController())
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    /// For the tests: an app that shows another root when it comes back, as many do with a login screen, and dismisses nothing.
    func applicationWillEnterForeground(_ application: UIApplication) {
        guard ProcessInfo.processInfo.environment["ZL_OTHER_ROOT"] == "1", let window else { return }
        let next = UINavigationController(rootViewController: HomeViewController())
        before = window.rootViewController          // still used somewhere, so it is not freed
        window.rootViewController = next
        // What UIKit can leave of the sheet that was over the old one.
        if next.view.window != nil { for left in window.subviews where !next.view.isDescendant(of: left) { left.removeFromSuperview() } }
    }

    /// For the tests: as if the app was just installed.
    private func forget() {
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return }
        try? FileManager.default.removeItem(at: support.appendingPathComponent("ZipLoggerChat"))
        UserDefaults.standard.removeObject(forKey: "user")
    }

    // ---- notifications --------------------------------------------------------------------------------------------------

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        ZipLoggerChat.shared.setPushToken(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("No notifications: \(error.localizedDescription)")
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if !ZipLoggerChat.shared.handleNotification(response.notification.request.content.userInfo) {
            // One of the app's own.
        }
        done()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        // Nothing over a conversation that is being read.
        done(ZipLoggerChat.shared.isShowing(notification.request.content.userInfo) ? [] : [.banner, .sound])
    }

    private let hebrew = [
        "close": "סגירה", "send": "שליחה", "conversations": "שיחות", "conversation": "שיחה", "newConversation": "שיחה חדשה", "writeMessage": "כתבו הודעה…", "you": "אתם", "team": "תמיכה",
        "older": "הודעות קודמות", "notSent": "לא נשלח.", "retry": "לנסות שוב", "unread": "חדש", "chat": "צ'אט", "invalid": "נא לבדוק את התשובה.", "chatEmail": "האימייל שלכם, למקרה שתצאו לפני שנענה (לא חובה)",
    ]
}
