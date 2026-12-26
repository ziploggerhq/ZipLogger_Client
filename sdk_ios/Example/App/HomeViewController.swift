import UIKit
import UserNotifications
import ZipLoggerChat

final class HomeViewController: UIViewController {
    private let help = UIButton(type: .system)
    private let sign = UIButton(type: .system)
    private let notify = UIButton(type: .system)
    private var user: String? {
        get { UserDefaults.standard.string(forKey: "user") }
        set { UserDefaults.standard.set(newValue, forKey: "user") }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "Example"
        view.backgroundColor = .systemBackground
        help.accessibilityIdentifier = "help"
        sign.accessibilityIdentifier = "sign"
        notify.setTitle("Allow notifications", for: .normal)
        help.addAction(UIAction { [weak self] _ in
            ZipLoggerChat.shared.open(from: self, message: ProcessInfo.processInfo.environment["ZL_MESSAGE"])
        }, for: .touchUpInside)
        sign.addAction(UIAction { [weak self] _ in self?.signInOrOut() }, for: .touchUpInside)
        notify.addAction(UIAction { [weak self] _ in self?.askForNotifications() }, for: .touchUpInside)

        let all = UIStackView(arrangedSubviews: [help, sign, notify])
        all.axis = .vertical
        all.spacing = 24
        all.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(all)
        NSLayoutConstraint.activate([all.centerXAnchor.constraint(equalTo: view.centerXAnchor), all.centerYAnchor.constraint(equalTo: view.centerYAnchor)])

        ZipLoggerChat.shared.onUnreadChange { [weak self] _ in self?.show() }
        ZipLoggerChat.shared.onAvailableChange { [weak self] _ in self?.show() }
        if user != nil { identify() }
        show()
    }

    private func show() {
        let unread = ZipLoggerChat.shared.unread
        help.setTitle(unread > 0 ? "Help (\(unread))" : "Help", for: .normal)
        help.isEnabled = ZipLoggerChat.shared.isAvailable
        sign.setTitle(user == nil ? "Sign in" : "Sign out", for: .normal)
    }

    private func signInOrOut() {
        if user == nil {
            user = ProcessInfo.processInfo.environment["ZL_USER"] ?? "user_1"
            identify()
        } else {
            user = nil
            ZipLoggerChat.shared.logout()
        }
        show()
    }

    private func identify() {
        // In a real app the hash comes from your server, with the answer to the sign-in. The identity secret is never in an app.
        guard let user else { return }
        ZipLoggerChat.shared.identify(user, userHash: ProcessInfo.processInfo.environment["ZL_USER_HASH"], name: "Dana Example", email: "dana@example.com")
    }

    private func askForNotifications() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { allowed, _ in
            guard allowed else { return }
            DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
        }
    }
}
