#if canImport(UIKit)
import UIKit
import ZipLoggerChatCore

/// What draws the chat: NativeChat or WebChat.
@MainActor protocol ChatScreen: UIViewController {
    /// Something the engine says is different.
    func refresh()
    /// A conversation was opened from outside: leave the list.
    func showThread()
    func announce(_ answers: [Message], in conversation: String)
}

/// The window of the chat: a sheet with one of the two looks in it.
@MainActor final class ChatViewController: UIViewController {
    private let engine: Engine
    private let web: Bool
    /// Told once: it was closed, or taken away with what it was shown over.
    var gone: @MainActor @Sendable () -> Void = {}
    private var screen: ChatScreen?
    private var placed = false          // it was on the screen
    private var ended = false

    init(engine: Engine, web: Bool) {
        (self.engine, self.web) = (engine, web)
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    deinit {
        // The app let go of the whole window it was in, for example.
        guard !ended else { return }
        let gone = self.gone
        Task { @MainActor in gone() }
    }

    /// The conversation on the screen.
    var seeing: String? { engine.seeing }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.accessibilityViewIsModal = true
        view.accessibilityIdentifier = "zl-chat"
        paint()
        let sentinel = Sentinel()
        sentinel.isHidden = true
        sentinel.moved = { [weak self] in self?.moved(in: $0) }
        view.addSubview(sentinel)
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
    func announce(_ answers: [Message], in conversation: String) { screen?.announce(answers, in: conversation) }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        // The screen inside hears of it after this, and draws itself again then: here it would still see what was before.
        if isViewLoaded, traitCollection.looksOther(than: previous) { paint() }
    }

    func leave(animated: Bool) {
        guard !isBeingDismissed, let presenter = presentingViewController else { return }
        presenter.dismiss(animated: animated)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Also when the sheet was pulled down. Not when something was opened over it.
        if isBeingDismissed || presentingViewController == nil { end() }
    }

    /// On the screen, on its way there, or under something that was opened over it.
    var isShown: Bool {
        guard placed else { return presentingViewController?.viewIfLoaded?.window != nil }
        var one: UIViewController? = self
        while let next = one {
            if next.viewIfLoaded?.window != nil { return true }
            one = next.presentedViewController
        }
        return false
    }

    /// An app that gives its window another root takes the chat away and dismisses nobody. UIKit tells of that differently in each
    /// version, or not at all; that the view is in no window any more is sure.
    private func moved(in window: UIWindow?) {
        guard window == nil else { placed = true; return }
        // Not at once: UIKit also takes views out to put them somewhere else.
        DispatchQueue.main.async { [weak self] in
            if let self, !self.isShown { self.end() }
        }
    }

    func end() {
        guard !ended else { return }
        ended = true
        gone()
        // Taken away, and not dismissed: it does not come back with the screen it was over.
        leave(animated: false)
    }

    /// The two-finger Z of VoiceOver.
    override func accessibilityPerformEscape() -> Bool {
        leave(animated: true)
        return true
    }
}

/// Says when the view it is in comes into a window or leaves it.
@MainActor private final class Sentinel: UIView {
    var moved: (UIWindow?) -> Void = { _ in }
    override func didMoveToWindow() {
        super.didMoveToWindow()
        moved(window)
    }
}

extension UIColor {
    convenience init(_ c: RGB, alpha: CGFloat = 1) {
        self.init(red: CGFloat(c.red) / 255, green: CGFloat(c.green) / 255, blue: CGFloat(c.blue) / 255, alpha: alpha)
    }
}

/// Links open outside the app, and only http and https ones.
extension UITraitCollection {
    /// Light or dark mode, or the text size, is another one.
    func looksOther(than previous: UITraitCollection?) -> Bool {
        previous?.userInterfaceStyle != userInterfaceStyle || previous?.preferredContentSizeCategory != preferredContentSizeCategory
    }
}

@MainActor func openOutside(_ url: URL) {
    guard let link = ChatText.link(url.absoluteString) else { return }
    UIApplication.shared.open(link, options: [:], completionHandler: nil)
}
#endif
