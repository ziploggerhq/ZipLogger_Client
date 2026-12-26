import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import ZipLoggerChatCore

/// The engine with real requests, real time and a real file, against sdk_ios/e2e/server.mjs. Without ZL_LIVE=1 they are skipped.
@MainActor final class LiveTests: XCTestCase {
    private let base = "http://127.0.0.1:15960", odd = "http://127.0.0.1:15961"
    private var folder = FileManager.default.temporaryDirectory
    private var warnings: [String] = []

    override func setUp() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["ZL_LIVE"] == "1", "needs node sdk_ios/e2e/server.mjs and ZL_LIVE=1")
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("zl-\(UUID().uuidString)")
        await test("reset")
    }
    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    @discardableResult private func test(_ what: String, _ body: Body = [:]) async -> JSON {
        var r = URLRequest(url: URL(string: "\(base)/_test/\(what)")!)
        r.httpMethod = "POST"
        r.httpBody = Data(JSON.object(body).source.utf8)
        let (data, _) = try! await URLSession.shared.data(for: r)
        return JSON.parse(data) ?? .null
    }

    private func app(_ vault: FakeKeeper) -> Engine {
        let memory = Memory(file: FileKeeper(folder.appendingPathComponent("chat/chat.json")), vault: vault, newId: Clock.real.newId)!
        let engine = Engine(service: Service(endpoint: base, key: "zk_sample", transport: WebTransport())!, memory: memory, clock: .real,
                            device: .init(appVersion: "1.0", language: { "en" }, timeZone: { "UTC" }), labels: Labels(), awake: true) { [unowned self] in self.warnings.append($0) }
        engine.start()
        return engine
    }

    private func until(_ what: String, _ seconds: Double = 15, line: UInt = #line, _ yes: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while !yes() {
            if Date() > end { XCTFail("never came: \(what)", line: line); return }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
    }

    private func texts(_ e: Engine) -> [String] { e.talk?.messages.map { "\($0.text) \($0.state?.rawValue ?? "sent")" } ?? [] }

    func testAConversationFromTheFirstMessageToTheBadge() async {
        let vault = FakeKeeper(), e = app(vault)
        var told: [String] = []
        e.onAnswer = { told.append($0.id) }
        await until("the chat") { e.isAvailable }
        XCTAssertEqual(e.chat?.title, "Acme Support")
        e.setPushToken("aabbcc")
        XCTAssertTrue(e.open(message: nil))
        e.send("Hello, שלום \u{2028}😀 <b>")
        e.see(e.talk?.at)
        await until("sent") { self.texts(e) == ["Hello, שלום \u{2028}😀 <b> sent"] }
        await test("answer", ["text": .string("Hi there"), "name": .string("Noa")])
        await until("the answer") { e.talk?.messages.last?.text == "Hi there" }
        XCTAssertEqual(e.talk?.messages.last?.name, "Noa")
        XCTAssertNotNil(e.talk?.messages.last?.date)
        XCTAssertEqual(told.count, 1)
        XCTAssertEqual(e.unread, 0)
        // Closed: the number for the badge. Coming back from the background looks at once.
        e.closed()
        await test("answer", ["text": .string("Are you there?")])
        e.background(); e.foreground()
        await until("the badge") { e.unread == 1 }
        // The device is told a little later than the rest, in one call with the conversation's secret.
        var state = JSON.null
        for _ in 0..<50 {
            state = await test("state")
            if state["devices"]?.items.first?["chatToken"]?.text != nil { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        let device = state["devices"]?.items.first
        XCTAssertEqual(device?["endpoint"], .string("aabbcc"))
        XCTAssertNotNil(device?["chatToken"]?.text)
        XCTAssertEqual(device?["chatToken"], state["conversations"]?.items.first?["token"])
        // The app is started again.
        e.stop()
        let next = app(vault)
        await until("the badge after a restart") { next.unread == 1 }
        XCTAssertTrue(next.open(message: nil)); next.see(next.talk?.at)
        await until("all messages") { next.talk?.messages.count == 3 && next.unread == 0 }
        next.stop()
        XCTAssertEqual(warnings, [])
    }

    func testNoConnectionThenTryAgainAndAKilledApp() async {
        let vault = FakeKeeper(), e = app(vault)
        await until("the chat") { e.isAvailable }
        await test("set", ["mode": .string("offline")])
        _ = e.open(message: nil)
        e.send("one"); e.send("two")
        XCTAssertEqual(texts(e), ["one sending", "two sending"])
        await until("failed") { self.texts(e) == ["one failed", "two failed"] }
        e.talk?.write("half a sentence")
        e.stop()          // killed
        await test("set", ["mode": .string("ok")])
        let next = app(vault)
        await until("both sent, in order") { self.texts(next) == ["one sent", "two sent"] }
        XCTAssertEqual(next.talk?.draft, "half a sentence")
        await test("set", ["mode": .string("503")])
        next.send("three")
        await until("failed") { self.texts(next).last == "three failed" }
        await test("set", ["mode": .string("ok")])
        if let id = next.talk?.messages.last?.id { next.talk?.again(id) }
        await until("sent") { self.texts(next) == ["one sent", "two sent", "three sent"] }
        let there = await test("state")["conversations"]?.items.first?["messages"]?.items.map { $0["text"] }
        XCTAssertEqual(there, [.string("one"), .string("two"), .string("three")])
        next.stop()
    }

    func testALongHistoryPageByPage() async {
        let vault = FakeKeeper(), e = app(vault)
        await until("the chat") { e.isAvailable }
        _ = e.open(message: nil); e.send("x"); e.see(e.talk?.at)
        await until("sent") { self.texts(e) == ["x sent"] }
        await test("fill", ["count": .int(120)])
        e.stop()
        let next = app(vault)
        await until("the chat") { next.isAvailable && next.talk?.rows.isEmpty == false }
        _ = next.open(message: nil); next.see(next.talk?.at)
        await until("the last page") { next.talk?.messages.first?.n == 71 }
        next.talk?.older()
        await until("one more") { next.talk?.messages.first?.n == 21 }
        next.talk?.older()
        await until("all") { next.talk?.messages.first?.n == 1 && next.talk?.more == false }
        XCTAssertEqual(next.talk?.messages.count, 120)
        next.stop()
    }

    func testTheTransportRefusesWhatItMust() async {
        let transport = WebTransport()
        let ask = { (path: String) async -> (Int, Int?) in
            var r = URLRequest(url: URL(string: "\(self.odd)/\(path)")!)
            r.httpMethod = "POST"
            return await withCheckedContinuation { done in transport.send(r) { status, data, _ in done.resume(returning: (status, data?.count)) } }
        }
        let redirect = await ask("redirect")
        XCTAssertFalse((200..<300).contains(redirect.0))
        let followed = await withCheckedContinuation { done in transport.send(URLRequest(url: URL(string: "\(odd)/was-followed")!)) { _, data, _ in done.resume(returning: data.map { String(decoding: $0, as: UTF8.self) }) } }
        XCTAssertEqual(followed, "[]")
        for path in ["large", "large-unsaid", "broken-off", "hang-up"] {
            let r = await ask(path)
            XCTAssertEqual(r.0, 0, path)
            XCTAssertNil(r.1, path)
        }
        _ = await ask("cookie")
        let cookie = await withCheckedContinuation { done in transport.send(URLRequest(url: URL(string: "\(odd)/cookie")!)) { _, data, _ in done.resume(returning: data.map { String(decoding: $0, as: UTF8.self) }) } }
        XCTAssertEqual(cookie, "{\"cookie\":null}")
        // A session that is ended answers what was asked: nothing came.
        let silent = await withCheckedContinuation { done in
            transport.send(URLRequest(url: URL(string: "\(odd)/silent")!)) { status, _, _ in done.resume(returning: status) }
            transport.close()
        }
        XCTAssertEqual(silent, 0)
        let after = await ask("cookie")
        XCTAssertEqual(after.0, 0)
    }

    func testAnAnswerThatNeverComesEndsAfterTwentySeconds() async {
        let transport = WebTransport(), started = Date()
        let status = await withCheckedContinuation { done in transport.send(URLRequest(url: URL(string: "\(odd)/silent")!)) { status, _, _ in done.resume(returning: status) } }
        XCTAssertEqual(status, 0)
        XCTAssertEqual(Date().timeIntervalSince(started), 20, accuracy: 3)
        transport.close()
    }
}
