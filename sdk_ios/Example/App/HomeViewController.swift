import UIKit
import UserNotifications
import ZipLoggerChat

final class HomeViewController: UIViewController {
    private let help = UIButton(type: .system)
    private let sign = UIButton(type: .system)
    private let notify = UIButton(type: .system)
    private let menu = UIButton(type: .system)
    private var taps = 0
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
            self?.countForTheTests()
            ZipLoggerChat.shared.open(from: self, message: ProcessInfo.processInfo.environment["ZL_MESSAGE"])
        }, for: .touchUpInside)
        for (event, name) in [(UIControl.Event.touchDown, "down"), (.touchCancel, "cancel"), (.touchUpOutside, "outside"), (.touchUpInside, "up"), (.touchDragExit, "exit")] {
            help.addAction(UIAction { [weak self] _ in self?.note(name) }, for: event)
        }
        sign.addAction(UIAction { [weak self] _ in self?.signInOrOut() }, for: .touchUpInside)
        notify.addAction(UIAction { [weak self] _ in self?.askForNotifications() }, for: .touchUpInside)
        menu.setTitle("Menu", for: .normal)
        menu.accessibilityIdentifier = "menu"
        menu.addAction(UIAction { [weak self] _ in self?.showMenu() }, for: .touchUpInside)

        let all = UIStackView(arrangedSubviews: [help, sign, notify, menu])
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

    private var noted = ""
    private func note(_ what: String) {
        guard ProcessInfo.processInfo.environment["ZL_NOTE"] == "1" else { return }
        noted += " " + what
        title = noted
    }

    /// Whether a tap came here at all, or the simulator lost it.
    private func countForTheTests() {
        guard ProcessInfo.processInfo.environment["ZL_COUNT"] == "1" else { return }
        taps += 1
        help.accessibilityValue = "\(taps)"
    }

    private func showMenu() {
        present(MenuViewController(), animated: true)
        // For the tests: the chat is asked for while the menu is still coming.
        if ProcessInfo.processInfo.environment["ZL_WITH_MENU"] == "1" { ZipLoggerChat.shared.open() }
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

/// A sheet of the app's own that closes itself and opens the chat, without waiting for the one before the other.
final class MenuViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let contact = UIButton(type: .system)
        contact.setTitle("Contact us", for: .normal)
        contact.accessibilityIdentifier = "contact"
        contact.addAction(UIAction { [weak self] _ in
            self?.dismiss(animated: true)
            ZipLoggerChat.shared.open()
        }, for: .touchUpInside)
        contact.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(contact)
        NSLayoutConstraint.activate([contact.centerXAnchor.constraint(equalTo: view.centerXAnchor), contact.centerYAnchor.constraint(equalTo: view.centerYAnchor)])
    }
}
