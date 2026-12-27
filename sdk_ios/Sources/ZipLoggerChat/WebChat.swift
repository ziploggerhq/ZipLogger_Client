#if canImport(UIKit)
import UIKit
import WebKit
import ZipLoggerChatCore

/// The "web" look: the browser SDK's panel in a web view. The page is one file of this package. It gets the conversations from the app
/// and no key, no secret and no address; it has no network but https pictures (its own Content-Security-Policy), and can go nowhere.
@MainActor final class WebChat: UIViewController, ChatScreen, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate {
    private let html: String
    private let broken: () -> Void
    private let page: WKWebView
    private let mailbox = Mailbox()
    private var bridge: PageBridge?
    private var loads = 0          // asked for and not begun
    private var alive = false      // the page has said something
    private var ended = 0

    /// nil when the page is not in the app: then the native look is shown.
    init?(engine: Engine, close: @escaping () -> Void, broken: @escaping () -> Void) {
        guard let file = WebChat.file, let html = try? String(contentsOf: file, encoding: .utf8) else { return nil }
        self.html = html
        self.broken = broken
        let c = WKWebViewConfiguration()
        c.websiteDataStore = .nonPersistent()
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.dataDetectorTypes = []
        c.allowsAirPlayForMediaPlayback = false
        c.userContentController.add(mailbox, name: "ziplogger")
        page = Page(frame: .zero, configuration: c)
        super.init(nibName: nil, bundle: nil)
        page.navigationDelegate = self
        page.uiDelegate = self
        page.allowsLinkPreview = false
        page.allowsBackForwardNavigationGestures = false
        #if DEBUG
        if #available(iOS 16.4, *) { page.isInspectable = true }
        #endif
        let bridge = PageBridge(engine: engine, run: { [weak self] in self?.page.evaluateJavaScript($0, completionHandler: nil) }, open: { openOutside($0) }, close: close)
        self.bridge = bridge
        mailbox.received = { [weak self] text in
            guard let self else { return }
            self.alive = true
            bridge.received(text, rightToLeft: self.rightToLeft, language: Self.language)
        }
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    /// Where Bundle.module looks. That one ends the app when the bundle is not there.
    private static var file: URL? {
        for place in [Bundle.main.resourceURL, Bundle(for: WebChat.self).resourceURL, Bundle.main.bundleURL] {
            if let place, let file = Bundle(url: place.appendingPathComponent("ZipLoggerChat_ZipLoggerChat.bundle"))?.url(forResource: "chat", withExtension: "html") { return file }
        }
        return nil
    }

    override func loadView() {
        // The page itself keeps clear of the notch.
        page.scrollView.contentInsetAdjustmentBehavior = .never
        page.scrollView.isScrollEnabled = false
        page.scrollView.bounces = false
        page.scrollView.delegate = self
        page.isOpaque = false          // no white flash before the page has its colours
        page.backgroundColor = .clear
        page.scrollView.backgroundColor = .clear
        page.accessibilityIdentifier = "zl-web"
        page.translatesAutoresizingMaskIntoConstraints = false
        let around = UIView()
        around.backgroundColor = .clear
        around.addSubview(page)
        NSLayoutConstraint.activate([
            page.topAnchor.constraint(equalTo: around.topAnchor),
            page.leadingAnchor.constraint(equalTo: around.leadingAnchor),
            page.trailingAnchor.constraint(equalTo: around.trailingAnchor),
            // Under the keyboard, WebKit would push the page up until its header is off the screen.
            page.bottomAnchor.constraint(equalTo: around.keyboardLayoutGuide.topAnchor),
        ])
        view = around
    }

    /// The page is never longer than the screen. WebKit moves it all the same to show the box while the keyboard is still coming.
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollView.contentOffset != .zero { scrollView.contentOffset = .zero }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        load()
    }

    private func load() {
        bridge?.reloading()
        alive = false
        loads += 1
        page.loadHTMLString(html, baseURL: nil)
        // A web view too old for the page, or one that does not work.
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.giveUp() }
    }

    private func giveUp() { if !alive { broken() } }

    private var rightToLeft: Bool { view.effectiveUserInterfaceLayoutDirection == .rightToLeft }
    private static var language: String? { Bundle.main.preferredLocalizations.first ?? Locale.preferredLanguages.first }

    func refresh() { bridge?.update(rightToLeft: rightToLeft, language: Self.language) }
    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        if isViewLoaded, traitCollection.looksOther(than: previous) { restyle() }
    }

    /// Light and dark the page follows by itself. The text it measures when it is told something, and WebKit has the new size a moment later.
    private func restyle() {
        DispatchQueue.main.async { [weak self] in
            self?.bridge?.forget()
            self?.refresh()
        }
    }
    /// The page decides once, when it is loaded, whether it begins with the list.
    func showThread() { load() }
    /// The page's log is a live region: VoiceOver reads what is added to it.
    func announce(_ answers: [Message], in conversation: String) {}

    // ---- it goes nowhere ------------------------------------------------------------------------------------------------

    // The Objective-C names are written out: were one of these not found, WebKit would allow what it refuses.
    @objc(webView:decidePolicyForNavigationAction:decisionHandler:)
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // The one navigation there is: this file, loaded by this class.
        let ours = loads > 0 && navigationAction.targetFrame?.isMainFrame == true && navigationAction.navigationType == .other && navigationAction.request.url?.absoluteString == "about:blank"
        if ours { loads -= 1 }
        decisionHandler(ours ? .allow : .cancel)
    }

    @objc(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:)
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

    /// iOS ends the page's process when memory is short. What was written is in the engine; the page is loaded again.
    @objc(webViewWebContentProcessDidTerminate:)
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ended += 1
        if ended > 3 { broken() } else { load() }
    }
}

/// Without the bar of arrows above the keyboard: on a phone on its side it takes the room of the box to write in.
@MainActor private final class Page: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}

/// The web view keeps its message handlers alive: this small one, and not the screen.
@MainActor private final class Mailbox: NSObject, WKScriptMessageHandler {
    var received: (String) -> Void = { _ in }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let text = message.body as? String else { return }
        received(text)
    }
}
#endif
