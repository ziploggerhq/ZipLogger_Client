#if canImport(UIKit)
import UIKit
import ZipLoggerChatCore

/// What draws the chat: NativeChat or WebChat.
@MainActor protocol ChatScreen: UIViewController {
    /// Something the engine says is different.
    func refresh()
    /// Light or dark mode, or the text size, changed.
    func restyle()
    /// A conversation was opened from outside: leave the list.
    func showThread()
    func announce(_ conversation: Conversation)
}

/// The window of the chat: a sheet with one of the two looks in it.
@MainActor final class ChatViewController: UIViewController {
    private let engine: Engine
    private let web: Bool
    private let gone: (ChatViewController) -> Void
    private var screen: ChatScreen?
    private var ended = false

    /// `gone`: it was closed, by whatever way.
    init(engine: Engine, web: Bool, gone: @escaping (ChatViewController) -> Void) {
        (self.engine, self.web, self.gone) = (engine, web, gone)
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    /// The conversation on the screen.
    var seeing: String? { engine.seeing }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.accessibilityViewIsModal = true
        view.accessibilityIdentifier = "zl-chat"
        paint()
        let close = { [weak self] () -> Void in self?.leave(animated: true) }
        if web, let page = WebChat(engine: engine, close: close, broken: { [weak self] in self?.showNative(close) }) { show(page) } else { showNative(close) }
    }

    private func showNative(_ close: @escaping () -> Void) { show(NativeChat(engine: engine, close: close)) }

    private func show(_ next: ChatScreen) {
        if let old = screen {
            old.willMove(toParent: nil)
            old.view.removeFromSuperview()
            old.removeFromParent()
        }
        screen = next
        addChild(next)
        next.view.frame = view.bounds
        next.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(next.view)
        next.didMove(toParent: self)
        next.refresh()
    }

    private func paint() {
        // With "auto" the system decides, and a style set here would hide its changes.
        let look = Look(theme: engine.theme, systemIsDark: traitCollection.userInterfaceStyle == .dark)
        overrideUserInterfaceStyle = Look.followsSystem(engine.theme) ? .unspecified : look.dark ? .dark : .light
        view.backgroundColor = UIColor(look.background)
    }

    func refresh() {
        guard isViewLoaded else { return }
        paint()
        screen?.refresh()
    }

    func showThread() { screen?.showThread() }
    func announce(_ conversation: Conversation) { screen?.announce(conversation) }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        guard isViewLoaded, previous?.userInterfaceStyle != traitCollection.userInterfaceStyle || previous?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory else { return }
        paint()
        screen?.restyle()
    }

    func leave(animated: Bool) {
        guard !isBeingDismissed, let presenter = presentingViewController else { return }
        presenter.dismiss(animated: animated)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Also when the sheet was pulled down. Not when something was opened over it.
        guard !ended, isBeingDismissed || presentingViewController == nil else { return }
        ended = true
        gone(self)
    }

    /// The two-finger Z of VoiceOver.
    override func accessibilityPerformEscape() -> Bool {
        leave(animated: true)
        return true
    }
}

extension UIColor {
    convenience init(_ c: RGB, alpha: CGFloat = 1) {
        self.init(red: CGFloat(c.red) / 255, green: CGFloat(c.green) / 255, blue: CGFloat(c.blue) / 255, alpha: alpha)
    }
}

/// Links open outside the app, and only http and https ones.
@MainActor func openOutside(_ url: URL) {
    guard let link = ChatText.link(url.absoluteString) else { return }
    UIApplication.shared.open(link, options: [:], completionHandler: nil)
}
#endif
