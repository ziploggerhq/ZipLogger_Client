import CoreText
import XCTest
@testable import ZipLoggerChatCore

@MainActor final class RulesTests: XCTestCase {
    func testOnlyAddressesThatCannotRunCodeAreLinks() async {
        for good in ["https://a.example/x", "http://a.example/", "HTTPS://a.example/ä?q=שלום#x"] { XCTAssertNotNil(ChatText.link(good), good) }
        for bad in ["javascript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "vbscript:x", "//evil.example", "/orders", "/\\evil.example", "https://user:pw@a.example/",
                    "https://user@a.example/", "mailto:a@b.co", "tel:1", "file:///etc/passwd", "https://", "", "https://a.example/" + String(repeating: "x", count: 2_100)] {
            XCTAssertNil(ChatText.link(bad), bad)
        }
        XCTAssertNil(ChatText.picture("http://a.example/x.png"))
        XCTAssertNil(ChatText.picture("data:image/svg+xml,<svg onload=alert(1)>"))
        XCTAssertNotNil(ChatText.picture("https://a.example/x.png"))
    }

    func testAddressesInWhatPeopleWrite() async {
        let parts = { ChatText.linked($0).map { $0.url == nil ? $0.text : "[\($0.text)]" } }
        XCTAssertEqual(parts("See https://a.example/x. Or (http://b.example/y), ok?"), ["See ", "[https://a.example/x]", ". Or (", "[http://b.example/y]", "), ok?"])
        XCTAssertEqual(parts("https://a.example/a_(b)"), ["[https://a.example/a_(b)]"])
        XCTAssertEqual(parts("<b>no</b> javascript:alert(1) **x**"), ["<b>no</b> javascript:alert(1) **x**"])
        XCTAssertEqual(parts("https://u:p@a.example/ x"), ["https://u:p@a.example/ x"])
        XCTAssertEqual(parts("שלום 😀 https://a.example/דף!"), ["שלום 😀 ", "[https://a.example/דף]", "!"])
        XCTAssertEqual(parts(""), [])
        let long = String(repeating: "https://a.example/(", count: 260)
        XCTAssertEqual(ChatText.linked(long).map(\.text).joined(), long)
    }

    func testTheWayAMessageIsWritten() async {
        XCTAssertEqual(ChatText.rightToLeft("שלום world"), true)
        XCTAssertEqual(ChatText.rightToLeft("12: مرحبا"), true)
        XCTAssertEqual(ChatText.rightToLeft("Hello שלום"), false)
        XCTAssertNil(ChatText.rightToLeft("123 😀!"))
    }

    /// Where the parts are drawn, and not only which characters there are.
    func testANameAndATimeRunTheWayTheAppDoes() async {
        func drawn(_ text: String, _ part: String) -> CGFloat {
            let line = CTLineCreateWithAttributedString(NSAttributedString(string: text))
            let at = (text as NSString).range(of: part)
            return (CTLineGetOffsetForStringIndex(line, at.location, nil) + CTLineGetOffsetForStringIndex(line, at.location + at.length, nil)) / 2
        }
        for name in ["אתם", "Noa"] {
            let line = "\u{2068}\(name)\u{2069} · \u{2068}7:44\u{2069}"
            let hebrew = ChatText.line(line, rightToLeft: true), english = ChatText.line(line, rightToLeft: false)
            XCTAssertGreaterThan(drawn(hebrew, name), drawn(hebrew, "7:44"), "in a Hebrew app the name comes first from the right: \(name)")
            XCTAssertLessThan(drawn(english, name), drawn(english, "7:44"), "in an English app the name comes first from the left: \(name)")
        }
    }

    func testLengthsAreCountedAsZipLoggerCountsThem() async {
        XCTAssertEqual(ChatText.cut(String(repeating: "a", count: 5_001)).count, 5_000)
        XCTAssertEqual(ChatText.cut("ab😀", to: 3), "ab")
        XCTAssertEqual(ChatText.cut("ab😀", to: 4), "ab😀")
    }

    func testEmailsAndIds() async {
        for good in ["a@b.co", "a.b+c@sub.example.com"] { XCTAssertTrue(ChatText.isEmail(good), good) }
        for bad in ["", "a", "a@", "@b.co", "a b@c.co", "a@b..co", "a@b.co\n", String(repeating: "a", count: 320) + "@b.co"] { XCTAssertFalse(ChatText.isEmail(bad), bad) }
        XCTAssertTrue(ChatText.isId("0c9d2f4e-0000-4000-8000-000000000000"))
        for bad in ["short", "has space in it", "../../bootstrap", "אבגדהוזחט"] { XCTAssertFalse(ChatText.isId(bad), bad) }
    }

    func testFingerprintsAreTheBrowsers() async {
        XCTAssertEqual(["dana", "user_1", "דנה 😀", ""].map(ChatText.fingerprint), ["1p842qz", "t38aky", "18091mu", "ztntfp"])
    }

    func testTimesAsZipLoggerWritesThem() async {
        let ten = Date(timeIntervalSince1970: 1_798_279_200)
        XCTAssertEqual(ChatTime.parse("2026-12-26T10:00:00Z"), ten)
        XCTAssertEqual(ChatTime.parse("2026-12-26T10:00:00.0000000+00:00"), ten)
        XCTAssertEqual(ChatTime.parse("2026-12-26T12:30:00+02:30"), ten)
        XCTAssertEqual(ChatTime.parse("2026-12-26T10:00:00.5Z")?.timeIntervalSince(ten) ?? 0, 0.5, accuracy: 0.001)
        XCTAssertEqual(ChatTime.text(ten), "2026-12-26T10:00:00.000Z")
        for bad in ["", "today", "2026-13-26T10:00:00Z", "2026-12-26"] { XCTAssertNil(ChatTime.parse(bad), bad) }
    }

    func testTheLookHasTheBrowsersRules() async {
        let plain = Look(theme: .object([:]), systemIsDark: true)
        XCTAssertEqual(plain.accent, RGB(0x25, 0x63, 0xEB))
        XCTAssertEqual(plain.background, RGB(255, 255, 255))
        XCTAssertEqual(plain.radius, 12)
        XCTAssertFalse(plain.dark)
        // deeper('#2563eb', '#ffffff') in message.js
        XCTAssertEqual(plain.deeper, RGB(29, 77, 183))
        let auto: JSON = .object(["theme": .string("auto"), "accentColor": .string("#FFEE00"), "accentTextColor": .string("#000000"), "textColor": .string("red"), "background": .string("#12345"), "radius": .int(99)])
        XCTAssertTrue(Look(theme: auto, systemIsDark: true).dark)
        XCTAssertEqual(Look(theme: auto, systemIsDark: false).background, RGB(255, 255, 255))
        XCTAssertEqual(Look(theme: auto, systemIsDark: true).text, RGB(0xF3, 0xF4, 0xF6))
        XCTAssertEqual(Look(theme: auto, systemIsDark: true).radius, 48)
        XCTAssertEqual(Look(theme: auto, systemIsDark: true).deeper, RGB(255, 242, 56))
        for bad in ["#12345g", "#+12345", "123456", "#1234567", "#１２３４５６"] { XCTAssertNil(RGB(hex: bad), bad) }
    }

    func testAnEndpointIsHttpsOrThisMachine() async {
        let transport = Phone()
        let at = { Service(endpoint: $0, key: "zk_1", transport: transport)?.base.absoluteString }
        XCTAssertEqual(at("https://app.ziplogger.ai/"), "https://app.ziplogger.ai")
        XCTAssertEqual(at("http://localhost:5080"), "http://localhost:5080")
        XCTAssertEqual(at("http://127.0.0.1:5080//"), "http://127.0.0.1:5080")
        for bad in ["http://app.ziplogger.ai", "http://localhost.evil.example", "ftp://localhost", "app.ziplogger.ai", "https://u:p@a.example", "https://a.example?x=1", "https://a.example#x", ""] { XCTAssertNil(at(bad), bad) }
        for bad in ["", " ", "a\nb", "ключ"] { XCTAssertNil(Service(endpoint: "https://a.example", key: bad, transport: transport), bad) }
    }

    // ---- rows ---------------------------------------------------------------------------------------------------------

    private func rows(_ messages: [Message], more: Bool = false, chat: [String: JSON] = [:]) -> [ThreadRow] {
        ThreadRows.make(messages: messages, more: more, chat: ChatSettings(.object(chat)), labels: Labels(["you": "Me"]), words: Words(locale: Locale(identifier: "en_US"), timeZone: TimeZone(secondsFromGMT: 0)!))
    }

    func testTheThreadAsRows() async {
        let messages = [
            Message(n: 1, id: "a", mine: true, text: "one", at: "2026-12-25T10:00:00Z"),
            Message(n: 2, id: "b", mine: true, text: "two", at: "2026-12-25T10:05:00Z"),
            Message(n: 3, id: "c", mine: true, text: "three", at: "2026-12-25T10:16:00Z"),
            Message(n: 4, id: "d", mine: false, text: "four", at: "2026-12-26T09:00:00Z", name: "Noa"),
            Message(n: 5, id: "e", mine: false, text: "five", at: "2026-12-26T09:00:10Z"),
            Message(n: nil, id: "f", mine: true, text: "six", at: "2026-12-26T09:00:20Z", state: .sending),
            Message(n: nil, id: "g", mine: true, text: "seven", at: "2026-12-26T09:00:30Z", state: .failed),
        ]
        let all = rows(messages, chat: ["greeting": .string("Hi!"), "teamName": .string("Team")])
        XCTAssertEqual(all.map { $0.key.first }, ["h", "d", "b", "m", "m", "b", "m", "d", "b", "m", "b", "m", "b", "m", "m", "f"])
        XCTAssertEqual(all[0].kind, .greeting("Hi!"))
        XCTAssertEqual(all[1].kind, .day("Fri, Dec 25"))
        guard case .by(let me, true) = all[2].kind, case .by(let noa, false) = all[8].kind, case .by(let team, false) = all[10].kind else { return XCTFail("not who wrote it") }
        XCTAssertTrue(me.hasPrefix("\u{2068}Me\u{2069} · \u{2068}10:00"), me)
        XCTAssertTrue(noa.hasPrefix("\u{2068}Noa\u{2069} · \u{2068}9:00"), noa)
        XCTAssertTrue(team.hasPrefix("\u{2068}Team\u{2069} · "), team)
        XCTAssertEqual(all[13].kind, .message("six", mine: true, waiting: true))
        XCTAssertEqual(all[15].kind, .failed(id: "g"))
        // Earlier messages come before the greeting.
        XCTAssertEqual(rows(messages, more: true, chat: ["greeting": .string("Hi!")])[0].kind, .older)
        XCTAssertFalse(rows(messages, more: true, chat: ["greeting": .string("Hi!")]).contains { $0.key == "hi" })
    }

    func testNoKeyComesTwice() async {
        let day = { (id: String, at: String) in Message(n: 1, id: id, mine: false, text: id, at: at) }
        let all = rows([day("a", "2026-12-25T10:00:00Z"), day("b", "2026-12-26T10:00:00Z"), day("c", "2026-12-25T10:00:00Z"), day("c", "2026-12-25T10:00:00Z"), day("d", "nonsense")])
        XCTAssertEqual(Set(all.map(\.key)).count, all.count)
    }

    func testTheHeader() async {
        let chat = ChatSettings(.object(["title": .string("Help"), "teamName": .string("éclair"), "replyTime": .string("Soon")]))
        XCTAssertEqual(Header(chat: chat, labels: Labels(), listing: false, hasList: true), Header(chat: chat, labels: Labels(), listing: false, hasList: true))
        let thread = Header(chat: chat, labels: Labels(), listing: false, hasList: true)
        XCTAssertEqual([thread.title, thread.subtitle, thread.letter], ["Help", "Soon", "É"])
        XCTAssertTrue(thread.back)
        let list = Header(chat: chat, labels: Labels(), listing: true, hasList: true)
        XCTAssertEqual([list.title, list.subtitle], ["Conversations", nil])
        XCTAssertFalse(list.back)
        XCTAssertEqual(Header(chat: ChatSettings(.object([:])), labels: Labels(), listing: false, hasList: false).title, "Chat")
    }

    // ---- the page -----------------------------------------------------------------------------------------------------

    func testWhatThePageSaysIsNotTrusted() async {
        XCTAssertEqual(PageMessage(#"{"type":"ready"}"#), .ready)
        XCTAssertEqual(PageMessage(#"{"type":"open","id":"conversation-1"}"#), .open("conversation-1"))
        XCTAssertEqual(PageMessage(#"{"type":"send","text":"hi","email":"a@b.co"}"#), .send("hi", email: "a@b.co"))
        XCTAssertEqual(PageMessage(#"{"type":"send","text":"hi"}"#), .send("hi", email: nil))
        XCTAssertEqual(PageMessage(#"{"type":"draft","text":""}"#), .draft(""))
        XCTAssertEqual(PageMessage(#"{"type":"seeing","id":null}"#), .seeing(nil))
        XCTAssertEqual(PageMessage(#"{"type":"seeing","id":false}"#), .seeing(nil))
        XCTAssertEqual(PageMessage(#"{"type":"link","url":"https://a.example/x"}"#), .link(URL(string: "https://a.example/x")!))
        for bad in ["", "null", "[]", "{", #"{"type":"eval"}"#, #"{"type":5}"#, #"{"type":"open"}"#, #"{"type":"open","id":"../x"}"#, #"{"type":"open","id":7}"#, #"{"type":"send","text":" "}"#,
                    #"{"type":"send","text":"hi","email":"x"}"#, #"{"type":"send","text":"\#(String(repeating: "x", count: 5_001))"}"#, #"{"type":"draft"}"#, #"{"type":"seeing","id":true}"#,
                    #"{"type":"link","url":"javascript:alert(1)"}"#, #"{"type":"link","url":"file:///x"}"#, #"{"type":"link","url":"tel:123"}"#, #"{"type":"ready","x":"\#(String(repeating: "x", count: 70_000))"}"#] {
            XCTAssertNil(PageMessage(bad), String(bad.prefix(60)))
        }
    }

    func testWhatIsGivenToThePageIsDataAndNothingElse() async throws {
        let nasty = "</script><script>alert(1)</script>\u{2028}\u{2029}\"\\\n\u{0}\u{1F}😀 ` ${x}"
        let source = JSON.object(["text": .string(nasty)]).source
        for no in ["<", "\u{2028}", "\u{2029}", "\n", "\u{0}"] { XCTAssertFalse(source.contains(no)) }
        XCTAssertEqual(JSON.parse(Data(source.utf8)), .object(["text": .string(nasty)]))
        let values: JSON = .array([.null, .bool(true), .int(-3), .double(0.5), .double(2), .double(.nan), .string(""), .object([:])])
        XCTAssertEqual(values.source, #"[null,true,-3,0.5,2,null,"",{}]"#)
    }

    func testThePageHearsOfAChangeOnceAndOfADraftOnlyWhenTheAppMadeIt() async throws {
        let x = Phone()
        x.start()
        var scripts: [String] = [], opened: [URL] = [], closed = 0
        let bridge = PageBridge(engine: x.engine, run: { scripts.append($0) }, open: { opened.append($0) }, close: { closed += 1 })
        let say = { bridge.received($0, rightToLeft: true, language: "he-IL") }
        _ = x.engine.open(message: "Hello <b>")
        bridge.update(rightToLeft: true, language: "he-IL")
        XCTAssertEqual(scripts, [])          // not before the page is there
        say(#"{"type":"ready"}"#)
        XCTAssertEqual(scripts.count, 1)
        XCTAssertTrue(scripts[0].hasPrefix("ZipLoggerChatView.state({") && scripts[0].hasSuffix("})"))
        let state = try XCTUnwrap(JSON.parse(Data(scripts[0].dropFirst("ZipLoggerChatView.state(".count).dropLast().utf8)))
        XCTAssertEqual(state["draft"], .string("Hello <b>"))
        XCTAssertEqual(state["dir"], .string("rtl"))
        XCTAssertEqual(state["current"], .null)
        XCTAssertEqual(state["wantsEmail"], .bool(true))
        XCTAssertEqual(state["theme"]?["accentColor"], .string("#112233"))
        // Nothing the page has no business with.
        for secret in ["zk_test", "app.example", "anonymousId"] { XCTAssertFalse(scripts[0].contains(secret), secret) }
        bridge.update(rightToLeft: true, language: "he-IL")
        say(#"{"type":"draft","text":"Hello there"}"#)
        XCTAssertEqual(scripts.count, 1)
        // The text size is not in the state, and only the page can measure it: the same again.
        bridge.forget(); bridge.update(rightToLeft: true, language: "he-IL")
        XCTAssertEqual(scripts.count, 2)
        XCTAssertTrue(scripts.removeLast().contains("Hello there"))
        XCTAssertEqual(x.engine.talk?.draft, "Hello there")
        say(#"{"type":"send","text":"Hello there"}"#)
        XCTAssertEqual(scripts.count, 2)
        XCTAssertTrue(scripts[1].contains(#""state":"sending""#))
        x.settle(); bridge.update(rightToLeft: true, language: "he-IL")
        XCTAssertFalse(scripts.last!.contains(#""state":"sending""#))
        XCTAssertFalse(scripts.last!.contains(x.last("/chat/messages")!["token"]!.text!))
        say(#"{"type":"link","url":"https://a.example/"}"#); say(#"{"type":"close"}"#); say(#"{"type":"open","id":"not-in-the-list"}"#)
        XCTAssertEqual([opened.count, closed], [1, 1])
        XCTAssertNotEqual(x.engine.talk?.at, "not-in-the-list")
        // The web content was ended by the system: the page is loaded again and hears everything.
        let before = scripts.count
        bridge.reloading(); bridge.update(rightToLeft: true, language: "he-IL")
        XCTAssertEqual(scripts.count, before)
        say(#"{"type":"ready"}"#)
        XCTAssertEqual(scripts.count, before + 1)
    }
}
