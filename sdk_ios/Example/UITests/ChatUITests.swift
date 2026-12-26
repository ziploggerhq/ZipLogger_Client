import XCTest

/// The sample app against sdk_ios/e2e/server.mjs, once for each look. Every scenario leaves a screenshot.
class ChatUITests: XCTestCase {
    /// NativeUITests and WebUITests say which.
    class var web: Bool { false }
    private var web: Bool { Self.web }
    private var app: XCUIApplication!

    override class var defaultTestSuite: XCTestSuite {
        // This class only holds the scenarios.
        self == ChatUITests.self ? XCTestSuite(name: "ChatUITests") : super.defaultTestSuite
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        XCUIDevice.shared.appearance = .light
        test("reset")
    }

    override func tearDownWithError() throws {
        if (testRun?.failureCount ?? 0) > 0 { shot("failed") }
        app?.terminate()
        XCUIDevice.shared.appearance = .light
    }

    // ---- the server's other side ----------------------------------------------------------------------------------------

    @discardableResult private func test(_ what: String, _ body: [String: Any] = [:]) -> [String: Any] {
        guard let url = URL(string: "http://localhost:15960/_test/\(what)"), let data = try? JSONSerialization.data(withJSONObject: body) else { XCTFail("not a request"); return [:] }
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
        wait(for: [came], timeout: 10)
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
        app.launchEnvironment = ["ZL_ENDPOINT": "http://localhost:15960", "ZL_KEY": "zk_sample", "ZL_LOOK": web ? "web" : "native", "ZL_FORGET": forget ? "1" : "0"].merging(environment) { _, new in new }
        app.launch()
    }

    private func open() {
        let help = app.buttons["help"]
        XCTAssertTrue(help.waitForExistence(timeout: 20))
        until("the chat is available") { help.isEnabled }
        help.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20), "the chat did not open")
    }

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
        let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        a.name = "\(web ? "web" : "native")-\(name)"
        a.lifetime = .keepAlways
        add(a)
    }

    private func keyboardCoversNothing() {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return XCTFail("no keyboard") }
        XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "the keyboard is over the box")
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
        // Close is on the left, and the send button too.
        XCTAssertLessThan(button("zl-close", "סגירה").frame.midX, app.frame.midX)
        XCTAssertLessThan(button("zl-send", "שליחה").frame.midX, field.frame.midX)
        shot("rtl")
    }

    func testDark() {
        test("reset", ["theme": ["theme": "auto", "accentColor": "#7c3aed"]])
        XCUIDevice.shared.appearance = .dark
        launch()
        open()
        say("In the dark")
        until("the message at the server") { self.sent.count == 1 }
        shot("dark")
        // And while it is open.
        XCUIDevice.shared.appearance = .light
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
