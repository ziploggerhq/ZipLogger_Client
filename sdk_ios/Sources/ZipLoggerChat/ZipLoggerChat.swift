#if canImport(UIKit)
import UIKit
import os
import ZipLoggerChatCore

/// How the chat looks: the platform's own controls, or the panel of ZipLogger's browser SDK. Both show the same conversations.
@objc(ZLChatLook) public enum ZipLoggerChatLook: Int {
    /// What the workspace chose in ZipLogger: Engage → Settings → Chat → "In mobile apps".
    case auto
    case native
    case web
}

@objc(ZLChatOptions) public final class ZipLoggerChatOptions: NSObject {
    /// https only, except http to `localhost`, `127.0.0.1` and `10.0.2.2`.
    @objc public var endpoint = "https://app.ziplogger.ai"
    @objc public var look = ZipLoggerChatLook.auto
    /// Texts of your own in place of the English ones, see the README for the keys.
    @objc public var labels: [String: String] = [:]
    /// The app's own version when nil.
    @objc public var appVersion: String?

    @objc public override init() { super.init() }

    public convenience init(look: ZipLoggerChatLook = .auto, labels: [String: String] = [:], endpoint: String? = nil, appVersion: String? = nil) {
        self.init()
        self.look = look
        self.labels = labels
        if let endpoint { self.endpoint = endpoint }
        self.appVersion = appVersion
    }
}

/// ZipLogger's chat inside your app. Everything is called on the main thread, and nothing throws into the app.
///
///     ZipLoggerChat.shared.start(apiKey: "zk_...")
///     ZipLoggerChat.shared.open()
@MainActor @objc(ZLChat) public final class ZipLoggerChat: NSObject {
    @objc public static let shared = ZipLoggerChat()

    private struct Setup { let apiKey: String, endpoint: String, look: ZipLoggerChatLook, labels: [String: String], appVersion: String? }

    private var setup: Setup?
    private var engine: Engine?
    /// What was called while the device was locked and nothing could be read. Done when it is unlocked.
    private var waiting: [(Engine) -> Void] = []
    private var watching: [NSObjectProtocol] = []
    private var unreadListeners: [(Int) -> Void] = []
    private var availableListeners: [(Bool) -> Void] = []
    private weak var window: ChatViewController?
    /// Stops the opening that waits for the app's own screens, while there is one.
    private var opening: Clock.Cancel?
    private static let log = Logger(subsystem: "dev.ziplogger.chat", category: "chat")

    private override init() { super.init() }

    // ---- start --------------------------------------------------------------------------------------------------------

    /// Starts the chat, or starts it again with other values. Call it when the app starts.
    @objc(startWithApiKey:options:) public func start(apiKey: String, options: ZipLoggerChatOptions? = nil) {
        let options = options ?? ZipLoggerChatOptions()
        let next = Setup(apiKey: apiKey, endpoint: options.endpoint, look: options.look, labels: options.labels, appVersion: options.appVersion)
        if let engine {
            stopOpening()
            window?.leave(animated: false)
            let had = engine.unread
            engine.stop()
            self.engine = nil
            if had > 0 { tellUnread(0) }
        }
        setup = next
        watch()
        begin()
    }

    /// As Safari writes it.
    private static var agent: String {
        let version = UIDevice.current.systemVersion.replacingOccurrences(of: ".", with: "_")
        return UIDevice.current.userInterfaceIdiom == .pad ? "ZipLoggerChat (iPad; CPU OS \(version) like Mac OS X)" : "ZipLoggerChat (iPhone; CPU iPhone OS \(version) like Mac OS X) Mobile"
    }

    private func begin() {
        guard let setup, engine == nil else { return }
        guard let service = Service(endpoint: setup.endpoint, key: setup.apiKey, transport: WebTransport(agent: Self.agent)) else {
            Self.warn("The key or the endpoint cannot be one. The chat does not start.")
            waiting = []
            tellAvailable(false)
            return
        }
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            Self.warn("This app has no folder to keep things in. The chat does not start.")
            return
        }
        let file = FileKeeper(support.appendingPathComponent("ZipLoggerChat", isDirectory: true).appendingPathComponent("chat.json"))
        // Locked since the device was started: again when it is unlocked, see watch().
        guard let memory = Memory(file: file, vault: KeychainKeeper(account: "chat"), newId: Clock.real.newId, warn: Self.warn) else { return }
        let version = setup.appVersion ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        let device = Engine.Device(appVersion: version, language: { Locale.preferredLanguages.first }, timeZone: { TimeZone.current.identifier })
        let engine = Engine(service: service, memory: memory, clock: .real, device: device, labels: Labels(setup.labels), awake: UIApplication.shared.applicationState != .background, warn: Self.warn)
        engine.onUnread = { [weak self] in self?.tellUnread($0) }
        engine.onAvailable = { [weak self] on in
            if !on { self?.window?.leave(animated: true) }
            self?.tellAvailable(on)
        }
        engine.onChange = { [weak self] in self?.window?.refresh() }
        engine.onAnswer = { [weak self] in self?.window?.announce($1, in: $0) }
        self.engine = engine
        for call in waiting { call(engine) }
        waiting = []
        engine.start()
        // Whoever has no chat hears that too, once.
        if !engine.isAvailable { tellAvailable(false) }
    }

    private func watch() {
        guard watching.isEmpty else { return }
        let on = { (name: Notification.Name, fn: @escaping @MainActor @Sendable (ZipLoggerChat) -> Void) in
            self.watching.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { if let self { fn(self) } }
            })
        }
        on(UIApplication.willEnterForegroundNotification) { $0.begin(); $0.engine?.foreground() }
        on(UIApplication.didBecomeActiveNotification) { $0.begin(); $0.engine?.foreground() }
        on(UIApplication.didEnterBackgroundNotification) { $0.engine?.background() }
        on(UIApplication.protectedDataDidBecomeAvailableNotification) { $0.begin() }
    }

    private func with(_ call: @escaping (Engine) -> Void) {
        if let engine { call(engine) } else { waiting.append(call) }
    }

    private static func warn(_ text: String) { log.warning("\(text, privacy: .public)") }

    // ---- who ----------------------------------------------------------------------------------------------------------

    /// Who uses the app. Without `userHash`, made by your server, conversations are only found on the device they were written on.
    @objc public func identify(_ userId: String, userHash: String? = nil, name: String? = nil, email: String? = nil, traits: [String: Any]? = nil) {
        with { $0.identify(userId, userHash: userHash, name: name, email: email, traits: traits) }
    }

    /// Nobody is signed in any more. Their conversations are not shown, and this device gets no notifications about them.
    @objc public func logout() { with { $0.logout() } }

    // ---- the window ---------------------------------------------------------------------------------------------------

    /// Opens the chat over `presenter`, or over what is on the screen; when that is just coming or going, a moment later. `message` is
    /// put in the box and not sent. False, and nothing is shown, when the chat is switched off or not started.
    @discardableResult @objc(openFrom:message:) public func open(from presenter: UIViewController? = nil, message: String? = nil) -> Bool {
        show(from: presenter, message: message, conversation: nil)
    }

    @objc public func close() {
        stopOpening()
        window?.leave(animated: true)
    }

    @objc public var isOpen: Bool { opening != nil || shown != nil }

    /// The chat that is on the screen and stays there.
    private var shown: ChatViewController? {
        guard let window, engine?.isOpen == true, window.isShown, !window.isBeingDismissed else { return nil }
        return window
    }

    private func show(from presenter: UIViewController?, message: String?, conversation: String?) -> Bool {
        stopOpening()
        guard let engine, engine.isAvailable else { return false }
        if let shown {
            guard engine.open(message: message, conversation: conversation) else { return false }
            shown.showThread()
            return true
        }
        guard let top = Self.top(presenter) else { Self.warn("There is no window to open the chat over."); return false }
        if !present(engine, over: top, message: message, conversation: conversation) { wait(for: presenter, message: message, conversation: conversation, tries: 60) }
        return true
    }

    /// False when UIKit cannot show anything over `top` now. It would only write that to the log.
    private func present(_ engine: Engine, over top: UIViewController, message: String?, conversation: String?, anyway: Bool = false) -> Bool {
        // One that the app took away without dismissing it.
        if let window, !window.isBeingDismissed { window.end() }
        guard anyway || !Self.moves(top), engine.open(message: message, conversation: conversation) else { return false }
        let web = setup?.look == .web || (setup?.look != .native && engine.chat?.wantsWeb == true)
        let window = ChatViewController(engine: engine, web: web)
        window.gone = { [weak self, weak window] in
            // Opened again before the one before was off the screen: that one says nothing any more.
            guard let self, self.window == nil || self.window === window else { return }
            self.window = nil
            engine.closed()
        }
        self.window = window
        top.present(window, animated: true)
        guard window.presentingViewController != nil else { window.end(); return false }
        return true
    }

    /// The app is just closing its menu, or opening a sheet of its own: the chat comes when that is done.
    private func wait(for presenter: UIViewController?, message: String?, conversation: String?, tries: Int) {
        opening = Clock.real.later(50) { [weak self, weak presenter] in
            guard let self else { return }
            self.opening = nil
            guard let engine = self.engine, engine.isAvailable else { return }
            // The presenter may be what was closed.
            if let top = Self.top(presenter) ?? Self.top(nil), self.present(engine, over: top, message: message, conversation: conversation, anyway: tries == 0) { return }
            guard tries > 0 else { Self.warn("The app's screens did not come to rest. The chat was not opened."); return }
            self.wait(for: presenter, message: message, conversation: conversation, tries: tries - 1)
        }
    }

    private func stopOpening() {
        opening?()
        opening = nil
    }

    /// Whether it, or something it is in or over, is coming or going.
    private static func moves(_ top: UIViewController) -> Bool {
        // top(_:) stops only below one that is going.
        if top.presentedViewController != nil { return true }
        var one: UIViewController? = top
        while let next = one {
            if next.isBeingPresented || next.isBeingDismissed { return true }
            one = next.parent ?? next.presentingViewController
        }
        return false
    }

    private static func top(_ presenter: UIViewController?) -> UIViewController? {
        var top = presenter
        if top == nil {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first { $0.activationState == .foregroundInactive } ?? scenes.first
            top = scene?.windows.first { $0.isKeyWindow }?.rootViewController ?? scene?.windows.first?.rootViewController
        }
        // Over a view that is not on the screen, UIKit shows nothing.
        guard top?.viewIfLoaded?.window != nil else { return nil }
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }

    // ---- what the app shows itself --------------------------------------------------------------------------------------

    /// Answers the user has not seen, for a badge on your own button.
    @objc public var unread: Int { engine?.unread ?? 0 }
    /// Called with the new number each time it changes.
    @objc public func onUnreadChange(_ listener: @escaping (Int) -> Void) { unreadListeners.append(listener) }

    /// Whether the workspace has the chat switched on. Hide your button while it is not.
    @objc public var isAvailable: Bool { engine?.isAvailable ?? false }
    /// Called with the new state each time it changes, and once after a start without a chat.
    @objc public func onAvailableChange(_ listener: @escaping (Bool) -> Void) { availableListeners.append(listener) }

    private func tellUnread(_ n: Int) { for listener in unreadListeners { listener(n) } }
    private func tellAvailable(_ on: Bool) { for listener in availableListeners { listener(on) } }

    // ---- push -----------------------------------------------------------------------------------------------------------

    /// The token of `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`; nil = no notifications any more. ZipLogger never
    /// asks the user for permission.
    @objc public func setPushToken(_ token: Data?) {
        let hex = token.map { $0.map { String(format: "%02x", $0) }.joined() }
        with { $0.setPushToken(hex) }
    }

    /// True when the notification is about the chat; it opens that conversation. Call it when the user pressed the notification.
    @discardableResult @objc(handleNotification:from:) public func handleNotification(_ userInfo: [AnyHashable: Any], from presenter: UIViewController? = nil) -> Bool {
        guard let conversation = Self.conversation(userInfo) else { return false }
        _ = show(from: presenter, message: nil, conversation: conversation)
        return true
    }

    /// Whether a notification that just arrived need not be shown, because the user is reading that conversation.
    @objc public func isShowing(_ userInfo: [AnyHashable: Any]) -> Bool {
        guard let conversation = Self.conversation(userInfo) else { return false }
        return isOpen && window?.seeing == conversation
    }

    private static func conversation(_ userInfo: [AnyHashable: Any]) -> String? {
        guard let ours = userInfo["ziplogger"] as? [String: Any], let id = ours["chat"] as? String, ChatText.isId(id) else { return nil }
        return id
    }
}
#endif
