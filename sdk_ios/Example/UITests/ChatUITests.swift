import XCTest

/// The sample app against sdk_ios/e2e/server.mjs, once for each look. Every scenario leaves a screenshot.
class ChatUITests: XCTestCase {
    /// NativeUITests and WebUITests say which.
    class var web: Bool { false }
    private var web: Bool { Self.web }
    private var app: XCUIApplication!
    private var resized = false
    private var darkened = false

    override class var defaultTestSuite: XCTestSuite {
        // This class only holds the scenarios.
        self == ChatUITests.self ? XCTestSuite(name: "ChatUITests") : super.defaultTestSuite
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        test("reset")
    }

    override func tearDownWithError() throws {
        if (testRun?.failureCount ?? 0) > 0 { shot("failed") }
        app?.terminate()
        if darkened { appearance("light") }
        if resized { textSize("large") }
    }

    // ---- the server's other side ----------------------------------------------------------------------------------------

    @discardableResult private func test(_ what: String, _ body: [String: Any] = [:]) -> [String: Any] { ask("15960/_test/\(what)", body) }

    /// The text size of the whole simulator, as somebody changes it in Settings or the Control Center.
    private func textSize(_ size: String) {
        resized = size != "large"
        XCTAssertNil(ask("15961/text-size/\(size)", [:], 60)["error"])
    }

    private func appearance(_ name: String) {
        darkened = name != "light"
        XCTAssertNil(ask("15961/appearance/\(name)", [:], 60)["error"])
    }

    private func ask(_ what: String, _ body: [String: Any], _ seconds: TimeInterval = 10) -> [String: Any] {
        guard let url = URL(string: "http://localhost:\(what)"), let data = try? JSONSerialization.data(withJSONObject: body) else { XCTFail("not a request"); return [:] }
        var r = URLRequest(url: url)
        r.httpMethod = "POST"
        r.httpBody = data
        final class Box: @unchecked Sendable { var value: [String: Any] = [:] }
        let out = Box()
        let came = expectation(description: what)
        URLSession.shared.dataTask(with: r) { data, _, error in
            if let error { XCTFail("Is sdk_ios/e2e/server.mjs running? \(error)") }
            out.value = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            came.fulfill()
        }.resume()
        wait(for: [came], timeout: seconds)
        return out.value
    }

    private var sent: [String] {
        let conversations = test("state")["conversations"] as? [[String: Any]] ?? []
        return conversations.flatMap { $0["messages"] as? [[String: Any]] ?? [] }.filter { $0["from"] as? String == "visitor" }.compactMap { $0["text"] as? String }
    }

    // ---- the app --------------------------------------------------------------------------------------------------------

    private func launch(_ environment: [String: String] = [:], arguments: [String] = [], forget: Bool = true) {
        app = XCUIApplication()
        app.launchArguments = arguments
        app.launchEnvironment = ["ZL_ENDPOINT": "http://localhost:15960", "ZL_KEY": "zk_sample", "ZL_LOOK": web ? "web" : "native", "ZL_FORGET": forget ? "1" : "0", "ZL_COUNT": "1"].merging(environment) { _, new in new }
        app.launch()
    }

    private func open() {
        let help = app.buttons["help"]
        XCTAssertTrue(help.waitForExistence(timeout: 20))
        until("the chat is available") { help.isEnabled }
        let before = help.value as? String ?? ""
        help.tap()
        if field.waitForExistence(timeout: 20) { return }
        // A simulator that hangs can lose a tap. The app counts the ones that came: when this one did, the chat had to open.
        guard help.exists, help.value as? String ?? "" == before, !app.buttons["zl-close"].exists else { return XCTFail(notOpen) }
        print("NOTE a tap on Help never came to the app, tapping again")
        shot("lost-tap")
        help.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20), notOpen)
    }

    /// On a simulator that has just started, the first web page can take longer than the 10 seconds after which the native look is shown.
    private var notOpen: String { web && app.buttons["zl-close"].exists ? "the page said nothing for 10 seconds, and the native look was shown" : "the chat did not open" }

    private var field: XCUIElement { web ? app.webViews.textViews.firstMatch : app.textViews["zl-field"] }
    private func button(_ native: String, _ page: String) -> XCUIElement { web ? app.webViews.buttons[page].firstMatch : app.buttons[native].firstMatch }

    private func text(_ words: String) -> XCUIElement {
        let scope = web ? app.webViews.firstMatch : app.descendants(matching: .any)["zl-chat"].firstMatch
        return scope.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", words, words)).firstMatch
    }

    private func write(_ words: String) {
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 10), "turn off Simulator → I/O → Keyboard → Connect Hardware Keyboard")
        field.typeText(words)
        // The first keyboard of a simulator is slow, and a tap would come before the last letters.
        until("what was typed") { (self.field.value as? String)?.hasSuffix(words) == true }
    }

    private func say(_ words: String, send: String = "Send") {
        write(words)
        button("zl-send", send).tap()
    }

    private func see(_ words: String, _ seconds: TimeInterval = 25) { XCTAssertTrue(text(words).waitForExistence(timeout: seconds), "\"\(words)\" is not on the screen") }

    private func until(_ what: String, _ seconds: TimeInterval = 40, _ yes: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !yes() {
            if Date() > end { XCTFail("Never came: \(what)"); return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        }
    }

    private func shot(_ name: String) {
        // A simulator that hangs gives no picture. That says nothing about the chat, and what comes after it still does.
        let options = XCTExpectedFailure.Options()
        options.isStrict = false
        options.issueMatcher = { $0.compactDescription.contains("Failed to get screenshot") }
        let picture = XCTExpectFailure("The simulator gave no picture", options: options) { () -> XCUIScreenshot? in XCUIScreen.main.screenshot() }
        guard let picture else { print("NOTE no picture of \(name)"); return }
        let a = XCTAttachment(screenshot: picture)
        a.name = "\(web ? "web" : "native")-\(name)"
        a.lifetime = .keepAlways
        add(a)
    }

    private func keyboardCoversNothing(close: String = "Close") {
        // Nor does it push the header off the screen.
        XCTAssertTrue(button("zl-close", close).isHittable, "the header is not on the screen")
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return XCTFail("no keyboard") }
        XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "the keyboard is over the box")
    }

    /// Whether the middle of the screen is dark, as somebody sees it.
    private var isDark: Bool {
        guard let image = XCUIScreen.main.screenshot().image.cgImage,
              let part = image.cropping(to: CGRect(x: image.width / 4, y: image.height * 2 / 5, width: image.width / 2, height: image.height / 10)) else { XCTFail("no screenshot"); return false }
        var pixel = [UInt8](repeating: 0, count: 4)
        let one = CGContext(data: &pixel, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        one?.interpolationQuality = .medium
        one?.draw(part, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return Int(pixel[0]) + Int(pixel[1]) + Int(pixel[2]) < 3 * 90
    }

    // ---- scenarios --------------------------------------------------------------------------------------------------------

    func testAConversationAndTheBadge() {
        launch()
        open()
        see("Hi! How can we help?")
        shot("1-empty")
        say("My order did not arrive")
        until("the message at the server") { self.sent == ["My order did not arrive"] }
        keyboardCoversNothing()
        let agent = (test("state")["calls"] as? [[String: Any]])?.last?["agent"] as? String ?? ""
        XCTAssertTrue(agent.contains("iPhone; CPU iPhone OS") && agent.hasSuffix(" Mobile"), "the team sees that it is a phone, not: \(agent)")
        test("answer", ["text": "Which order is it?", "name": "Noa"])
        see("Which order is it?")
        see("Noa")
        shot("2-answered")
        button("zl-close", "Close").tap()
        XCTAssertTrue(app.buttons["help"].waitForExistence(timeout: 10))
        until("the chat is closed") { self.app.buttons["help"].isHittable }
        test("answer", ["text": "Are you still there?"])
        until("the badge") { self.app.buttons["help"].label == "Help (1)" }
        shot("3-badge")
        open()
        see("Are you still there?")
        button("zl-close", "Close").tap()
        until("the badge is gone") { self.app.buttons["help"].label == "Help" }
    }

    func testNotSentAndTryAgain() {
        launch()
        open()
        test("set", ["mode": "503"])
        say("Is anybody there?")
        see("Not sent.", 60)
        shot("not-sent")
        XCTAssertEqual(sent, [])
        test("set", ["mode": "ok"])
        button("zl-again", "Try again").tap()
        until("the message at the server") { self.sent == ["Is anybody there?"] }
        until("no complaint any more") { !self.text("Not sent.").exists }
    }

    func testAKilledAppSendsWhatWasNotSent() {
        launch()
        open()
        test("set", ["mode": "503"])
        say("Written in a tunnel")
        see("Written in a tunnel")
        write("half a sen")
        app.terminate()
        test("set", ["mode": "ok"])
        launch(forget: false)
        until("the message at the server") { self.sent == ["Written in a tunnel"] }
        open()
        see("Written in a tunnel")
        XCTAssertEqual(field.value as? String, "half a sen")
        shot("relaunched")
    }

    func testSignedOutNothingOfItIsShown() {
        launch(["ZL_USER": "user_1"])
        XCTAssertTrue(app.buttons["sign"].waitForExistence(timeout: 20))
        app.buttons["sign"].tap()
        open()
        say("Only for Dana")
        until("the message at the server") { self.sent == ["Only for Dana"] }
        button("zl-close", "Close").tap()
        until("the chat is closed") { self.app.buttons["sign"].isHittable }
        app.buttons["sign"].tap()
        open()
        see("Hi! How can we help?")
        XCTAssertFalse(text("Only for Dana").exists)
        shot("signed-out")
    }

    func testRightToLeft() {
        test("reset", ["chat": ["title": "תמיכה", "teamName": "אקמי", "greeting": "שלום! איך אפשר לעזור?", "replyTime": "עונים תוך יום"]])
        launch(["ZL_HEBREW": "1"], arguments: ["-AppleLanguages", "(he)", "-AppleLocale", "he_IL", "-AppleTextDirection", "YES", "-NSForceRightToLeftWritingDirection", "YES"])
        open()
        see("שלום! איך אפשר לעזור?")
        say("English inside a Hebrew app", send: "שליחה")
        until("the message at the server") { self.sent.count == 1 }
        test("answer", ["text": "הנה 2 תשובות: https://example.com/עזרה."])
        see("הנה 2 תשובות")
        keyboardCoversNothing(close: "סגירה")
        // Close is on the left, and the send button too.
        XCTAssertLessThan(button("zl-close", "סגירה").frame.midX, app.frame.midX)
        XCTAssertLessThan(button("zl-send", "שליחה").frame.midX, field.frame.midX)
        shot("rtl")
    }

    func testDark() {
        test("reset", ["theme": ["theme": "auto", "accentColor": "#7c3aed"]])
        appearance("dark")
        launch()
        open()
        say("In the dark")
        until("the message at the server") { self.sent.count == 1 }
        see("In the dark")
        until("a dark chat", 10) { self.isDark }
        shot("dark")
        // And while it is open.
        appearance("light")
        until("a light chat", 10) { !self.isDark }
        see("In the dark")
        shot("dark-to-light")
    }

    func testBigText() {
        launch(arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        open()
        say("Very large letters")
        until("the message at the server") { self.sent.count == 1 }
        see("Very large letters")
        keyboardCoversNothing()
        XCTAssertTrue(button("zl-send", "Send").isHittable)
        XCTAssertTrue(button("zl-close", "Close").isHittable)
        shot("big-text")
    }

    func testSmallTextDoesNotZoomThePage() {
        textSize("extra-small")
        launch()
        open()
        let close = button("zl-close", "Close"), before = close.frame
        write("small letters")
        keyboardCoversNothing()
        // Zoomed, the header is larger, and its end is off the screen.
        XCTAssertEqual(close.frame.width, before.width, accuracy: 1)
        XCTAssertEqual(close.frame.midX, before.midX, accuracy: 1)
        XCTAssertTrue(close.isHittable)
        shot("small-text")
    }

    func testTheTextSizeChangesWhileTheChatIsOpen() {
        launch()
        open()
        say("Letters")
        until("the message at the server") { self.sent.count == 1 }
        let before = text("Letters").frame.height, box = field.frame.height
        textSize("accessibility-large")
        until("larger letters", 15) { self.text("Letters").frame.height > before * 1.4 }
        until("a box as high as its line", 5) { self.field.frame.height > box * 1.15 }
        shot("text-grown")
        write("Written in it, on more than one line")
        until("a box as high as its lines", 5) { self.field.frame.height > box * 2 }
        keyboardCoversNothing()
        shot("text-grown-written")
    }

    func testTheNewConversationButtonGrowsWithItsTitle() throws {
        try XCTSkipIf(web, "the page's button is as high as its text")
        launch(arguments: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        open()
        say("x")
        until("the message at the server") { self.sent.count == 1 }
        app.buttons["zl-back"].tap()
        let new = app.buttons["zl-new"]
        XCTAssertTrue(new.waitForExistence(timeout: 10))
        // One line of these letters is about 65 points high, and the title does not fit on one.
        XCTAssertGreaterThan(new.frame.height, 120)
        XCTAssertLessThanOrEqual(new.frame.maxY, app.frame.maxY)
        shot("big-text-list")
    }

    // ---- the app's own screens ----------------------------------------------------------------------------------------------

    func testTheAppShowsAnotherRootAndDismissesNothing() {
        launch(["ZL_OTHER_ROOT": "1"])
        open()
        say("Where is it?")
        until("the message at the server") { self.sent.count == 1 }
        XCUIDevice.shared.press(.home)
        until("the app is in the background") { self.app.state != .runningForeground }
        app.activate()
        until("the chat is gone with the old root") { self.app.buttons["help"].isHittable }
        // Nobody sees the answer, so it is not read.
        test("answer", ["text": "It is on its way"])
        until("the badge") { self.app.buttons["help"].label == "Help (1)" }
        shot("other-root")
        // And the button works.
        open()
        see("It is on its way")
        button("zl-close", "Close").tap()
        until("the badge is gone") { self.app.buttons["help"].label == "Help" }
    }

    func testOpenedFromAMenuThatIsJustClosing() {
        launch()
        let help = app.buttons["help"]
        XCTAssertTrue(help.waitForExistence(timeout: 20))
        until("the chat is available") { help.isEnabled }
        app.buttons["menu"].tap()
        let contact = app.buttons["contact"]
        XCTAssertTrue(contact.waitForExistence(timeout: 10))
        until("the menu is there") { contact.isHittable }
        contact.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20), notOpen)
        XCTAssertFalse(contact.exists)
        say("From the menu")
        until("the message at the server") { self.sent == ["From the menu"] }
        shot("from-a-menu")
        button("zl-close", "Close").tap()
        until("the chat is closed") { help.isHittable }
        test("answer", ["text": "Hello"])
        until("the badge") { help.label == "Help (1)" }
    }

    func testOpenedWhileAMenuIsJustComing() {
        launch(["ZL_WITH_MENU": "1"])
        let help = app.buttons["help"]
        XCTAssertTrue(help.waitForExistence(timeout: 20))
        until("the chat is available") { help.isEnabled }
        app.buttons["menu"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20), notOpen)
        // The menu is under it. Once, on a page that was drawn half a second before, the tap did nothing: then this says whether the next one does.
        let contact = app.buttons["contact"], closed = { contact.exists && contact.isHittable }
        let start = Date()
        button("zl-close", "Close").tap()
        let tapped = Date().timeIntervalSince(start), end = Date().addingTimeInterval(6)
        while !closed(), Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.3)) }
        if closed() { print("NOTE closed by the first tap, \(tapped) s") } else {
            print("NOTE the first tap did nothing, \(tapped) s")
            shot("not-closed")
            button("zl-close", "Close").tap()
        }
        until("the chat is closed") { closed() }
    }

    func testEarlierMessages() {
        launch()
        open()
        say("x")
        until("the message at the server") { self.sent.count == 1 }
        test("fill", ["count": 80])
        app.terminate()
        launch(forget: false)
        open()
        see("Message number 80")
        shot("long")
        // The page before it, for whoever reads back.
        let older = button("zl-older", "Earlier messages")
        for _ in 0..<15 where !(older.exists && older.isHittable) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        }
        older.tap()
        until("the first messages") { self.text("Message number 30").exists }
        shot("older")
    }

    func testALinkOpensOutsideAndTheChatStays() {
        launch()
        open()
        say("x")
        until("the message at the server") { self.sent.count == 1 }
        test("answer", ["text": "https://example.com/help"])
        see("https://example.com/help")
        let link = app.links.firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        print("the link is at \(link.frame), the message at \(text("https://example.com/help").frame)")
        link.tap()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        XCTAssertTrue(safari.wait(for: .runningForeground, timeout: 20))
        app.activate()
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        see("https://example.com/help")
    }

    func testTheWorkspaceChoosesTheLookAndNothingIsLost() {
        test("reset", ["chat": ["appLook": web ? "web" : "native"]])
        launch(["ZL_LOOK": "auto"])
        open()
        XCTAssertEqual(app.webViews.firstMatch.exists, web)
        write("not finished")
        app.terminate()
        // The other one from the next start on.
        test("set", ["chat": ["appLook": web ? "native" : "web"]])
        launch(["ZL_LOOK": "auto"], forget: false)
        let help = app.buttons["help"]
        XCTAssertTrue(help.waitForExistence(timeout: 20))
        // The answer of the start before is used until the new one is there.
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        help.tap()
        until("the other look") { self.app.webViews.firstMatch.exists != self.web }
        let other = web ? app.textViews["zl-field"] : app.webViews.textViews.firstMatch
        XCTAssertTrue(other.waitForExistence(timeout: 20))
        until("the draft") { other.value as? String == "not finished" }
        shot("look-changed")
    }

    func testFrozen() throws {
        guard let who = ProcessInfo.processInfo.environment["ZL_FREEZE"] else { throw XCTSkip("only when asked for") }
        launch(["ZL_NOTE": "1"])
        open()
        button("zl-close", "Close").tap()
        let help = app.buttons["help"]
        until("closed") { help.isHittable }
        for (delay, ms) in [(0, 0), (100, 4_000), (400, 4_000), (700, 4_000), (1_000, 4_000), (100, 10_000), (500, 10_000), (900, 10_000)] {
            for press in [0.1, 0.8] {
                let title = { self.app.navigationBars.firstMatch.identifier }
                let before = title(), count = help.value as? String ?? ""
                let middle = help.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                let froze = ms == 0 ? [:] : ask("15961/freeze/\(who)/\(delay)/\(ms)", [:])
                let start = Date()
                if press < 0.5 { middle.tap() } else { middle.press(forDuration: press) }
                let took = Date().timeIntervalSince(start)
                let opened = field.waitForExistence(timeout: 14)
                if opened { button("zl-close", "Close").tap(); _ = help.waitForExistence(timeout: 10); until("closed") { help.isHittable } }
                print("NOTE \(who) delay=\(delay) for=\(ms) press=\(press) took=\(String(format: "%.1f", took)) pids=\(froze["pids"] ?? "-") opened=\(opened) count=\(count)->\(help.value as? String ?? "") events:\(title().dropFirst(before == "Example" ? 0 : before.count))")
            }
        }
    }

    func testNoPicture() throws {
        guard ProcessInfo.processInfo.environment["ZL_FREEZE"] != nil else { throw XCTSkip("only when asked for") }
        launch()
        open()
        print("NOTE picture, froze \(ask("15961/freeze/render/0/90000", [:]))")
        let start = Date()
        shot("frozen")
        print("NOTE picture, went on after \(Date().timeIntervalSince(start)) s")
        RunLoop.current.run(until: Date().addingTimeInterval(max(1, 95 - Date().timeIntervalSince(start))))
        shot("thawed")
        XCTAssertTrue(field.exists)
    }

    func testNoChatNoButton() {
        test("reset", ["enabled": false])
        launch()
        XCTAssertTrue(app.buttons["help"].waitForExistence(timeout: 20))
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        XCTAssertFalse(app.buttons["help"].isEnabled)
    }

    func testTurnedOnItsSide() {
        launch()
        open()
        XCUIDevice.shared.orientation = .landscapeLeft
        write("wide")
        keyboardCoversNothing()
        shot("landscape")
    }
}

final class NativeUITests: ChatUITests {}
final class WebUITests: ChatUITests { override class var web: Bool { true } }
