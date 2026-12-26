import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import ZipLoggerChatCore

/// One app on one device, with a ZipLogger that answers what the test says.
@MainActor final class Phone: Transport {
    struct Call { let path: String, body: Body, request: URLRequest; subscript(_ key: String) -> JSON? { body[key] } }
    var calls: [Call] = []
    var statuses: [String: Int] = [:]
    var bootstrap: Body = ["enabled": .bool(true), "ttlSeconds": .int(300), "identity": .object(["verified": .bool(false)]), "theme": .object(["accentColor": .string("#112233")]),
                           "chat": .object(["title": .string("Help"), "askEmail": .bool(true), "appLook": .string("web")])]
    var rows: [JSON] = []
    var unread: [Int] = [], available: [Bool] = [], warnings: [String] = []
    let file: FakeKeeper, vault: FakeKeeper
    let time = FakeTime()
    private(set) var engine: Engine!
    private var answers: [() -> Void] = []

    init(file: FakeKeeper? = nil, vault: FakeKeeper? = nil, awake: Bool = true, key: String = "zk_test") {
        let file = file ?? FakeKeeper(), vault = vault ?? FakeKeeper()
        (self.file, self.vault) = (file, vault)
        let warn = { [unowned self] (text: String) in self.warnings.append(text) }
        let memory = Memory(file: file, vault: vault, newId: { UUID().uuidString.lowercased() }, warn: warn)!
        engine = Engine(service: Service(endpoint: "https://app.example/", key: key, transport: self)!, memory: memory, clock: time.clock,
                        device: .init(appVersion: "3.2.0", language: { "en-GB" }, timeZone: { "Europe/London" }), labels: Labels(), awake: awake, warn: warn)
        engine.onUnread = { [unowned self] in self.unread.append($0) }
        engine.onAvailable = { [unowned self] in self.available.append($0) }
    }

    func send(_ request: URLRequest, _ done: @escaping @MainActor (Int, Data?, String?) -> Void) {
        let path = String(request.url!.path.dropFirst("/engage/v1".count))
        guard case .object(let body)? = JSON.parse(request.httpBody!) else { return XCTFail("not JSON") }
        calls.append(Call(path: path, body: body, request: request))
        answers.append { [unowned self] in
            let status = self.statuses[path] ?? 200
            let data: Body
            switch path {
            case "/bootstrap": data = self.bootstrap
            case "/chat/conversations": data = ["conversations": .array(self.rows)]
            case "/chat/messages":
                if status == 200, !self.rows.contains(where: { $0["id"] == body["conversation"] }) { self.rows.append(row(body["conversation"]!.text!)) }
                data = ["conversation": row(body["conversation"]!.text!), "message": msg(1, body["id"]!.text!, "visitor", body["message"]!.text!)]
            case "/chat/thread": data = ["conversation": row(body["conversation"]!.text!), "messages": .array([]), "more": .bool(false)]
            default: data = ["status": .string("ok")]
            }
            done(status, status == 0 ? nil : Data(JSON.object(data).source.utf8), nil)
        }
    }

    func close() {}

    /// The network answers, and what waits at most `ms` happens. What looks for answers every few seconds would go on forever.
    func settle(_ ms: Int = 500) {
        for _ in 0..<20 {
            while !answers.isEmpty { answers.removeFirst()() }
            guard time.waiting.contains(where: { $0 <= ms }) else { return }
            time.pass(upTo: ms)
        }
    }
    func start() { engine.start(); settle() }
    func paths() -> [String] { calls.map(\.path) }
    func last(_ path: String) -> Call? { calls.last { $0.path == path } }
    func count(_ path: String) -> Int { calls.filter { $0.path == path }.count }
}

@MainActor final class EngineTests: XCTestCase {
    func testBeforeAnybodyWroteThereIsOneRequest() async {
        let x = Phone()
        XCTAssertFalse(x.engine.isAvailable)
        XCTAssertFalse(x.engine.open(message: nil))
        x.start()
        XCTAssertEqual(x.paths(), ["/bootstrap"])
        XCTAssertEqual(x.available, [true])
        let r = x.calls[0].request
        XCTAssertEqual(r.url?.absoluteString, "https://app.example/engage/v1/bootstrap")
        XCTAssertEqual(r.httpMethod, "POST")
        XCTAssertEqual(r.value(forHTTPHeaderField: "X-Api-Key"), "zk_test")
        XCTAssertEqual(r.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(r.timeoutInterval, 20)
        XCTAssertEqual(x.calls[0]["platform"], .string("ios"))
        XCTAssertEqual(x.calls[0]["appVersion"], .string("3.2.0"))
        XCTAssertEqual(x.calls[0]["timeZone"], .string("Europe/London"))
        XCTAssertNil(x.calls[0]["userId"])
        XCTAssertNotNil(x.calls[0]["anonymousId"]?.text)
        XCTAssertTrue(x.engine.chat!.wantsWeb)
    }

    func testSignedInWithAProofItLooksForConversations() async {
        let x = Phone()
        x.bootstrap["identity"] = .object(["verified": .bool(true)])
        x.rows = [row("conversation-1", unread: 2)]
        x.engine.identify("user_1", userHash: " ABC ", name: "Dana", email: "d@a.example", traits: ["plan": "pro", "seats": 3, "vip": true, "odd": NSObject()])
        x.start()
        XCTAssertEqual(x.count("/bootstrap"), 1)
        XCTAssertEqual(x.calls[0]["traits"], .object(["plan": .string("pro"), "seats": .int(3), "vip": .bool(true), "name": .string("Dana"), "email": .string("d@a.example")]))
        XCTAssertEqual(x.calls[0]["userHash"], .string("abc"))
        XCTAssertEqual(x.unread, [2])
        XCTAssertEqual(x.count("/chat/conversations"), 1)
        // The same again, as apps do at every start, costs nothing.
        x.engine.identify("user_1", userHash: "abc", name: "Dana", email: "d@a.example", traits: ["plan": "pro", "seats": 3, "vip": true])
        x.settle()
        XCTAssertEqual(x.count("/bootstrap"), 1)
        x.bootstrap["identity"] = .object(["verified": .bool(false)])
        x.engine.logout(); x.settle()
        XCTAssertEqual(x.unread, [2, 0])
        XCTAssertNil(x.last("/bootstrap")!["userId"])
        XCTAssertNil(x.last("/bootstrap")!["userHash"])
        XCTAssertNil(x.last("/bootstrap")!["traits"])
    }

    func testAnAppStartBeforeIdentifyIsTheSamePersonAndASecretIsOnlyInTheKeychain() async throws {
        let x = Phone()
        x.engine.identify("user_1", userHash: "hash-of-user-1", name: nil, email: nil, traits: nil)
        x.start()
        _ = x.engine.open(message: nil); x.engine.send("hello there"); x.settle()
        let token = try XCTUnwrap(x.last("/chat/messages")?["token"]?.text)
        let written = String(decoding: x.file.data!, as: UTF8.self)
        XCTAssertFalse(written.contains(token))
        XCTAssertFalse(written.contains("hash-of-user-1"))
        XCTAssertFalse(String(decoding: x.vault.data!, as: UTF8.self).contains("user_1"))
        let next = Phone(file: x.file, vault: x.vault)
        next.start()
        XCTAssertEqual(next.calls[0]["userId"], .string("user_1"))
        XCTAssertEqual(next.calls[0]["userHash"], .string("hash-of-user-1"))
        XCTAssertEqual(next.calls[0]["anonymousId"], x.calls[0]["anonymousId"])
        XCTAssertEqual(next.last("/chat/conversations")?["token"], .string(token))
    }

    func testAnAppThatWasDeletedAndInstalledAgainStartsAnew() async {
        let x = Phone()
        x.start(); x.engine.send("hello"); x.settle()
        XCTAssertNotNil(x.vault.data)
        let again = Phone(vault: x.vault)
        again.start()
        XCTAssertEqual(again.paths(), ["/bootstrap"])
        XCTAssertNotEqual(again.calls[0]["anonymousId"], x.calls[0]["anonymousId"])
    }

    func testWhileTheDeviceIsLockedNothingIsReadOrThrownAway() async {
        for one in [true, false] {
            let file = FakeKeeper(Data("{}".utf8)), vault = FakeKeeper(Data("{}".utf8))
            (one ? file : vault).locked = true
            XCTAssertNil(Memory(file: file, vault: vault, newId: { "x" }))
            XCTAssertEqual([file.data, vault.data], [Data("{}".utf8), Data("{}".utf8)])
        }
        // What cannot be read any more does not stop the app.
        let broken = Memory(file: FakeKeeper(Data("?".utf8)), vault: FakeKeeper(Data("?".utf8)), newId: { "new-one" })
        XCTAssertEqual(broken?.state.anonymousId, "new-one")
    }

    func testOfflineStartShowsTheLastKnownLookAndAsksAgainMoreAndMoreSeldom() async {
        let x = Phone()
        x.start()
        let next = Phone(file: x.file, vault: x.vault)
        next.statuses["/bootstrap"] = 0
        next.start()
        XCTAssertEqual(next.available, [true])
        XCTAssertEqual(next.engine.chat?.title, "Help")
        XCTAssertEqual(next.time.waiting, [5_000])
        next.settle(5_000)
        XCTAssertEqual(next.time.waiting, [10_000])
        next.statuses["/bootstrap"] = 401
        next.settle(10_000)
        XCTAssertEqual(next.time.waiting, [900_000])
        // Another workspace knows nothing of it.
        let other = Phone(file: x.file, vault: x.vault, key: "zk_other")
        other.statuses["/bootstrap"] = 0
        other.start()
        XCTAssertFalse(other.engine.isAvailable)
    }

    func testSwitchedOffTheChatClosesAndIsNotAvailable() async {
        for off: Body in [["enabled": .bool(false)], ["enabled": .bool(true), "ttlSeconds": .int(300)]] {
            let x = Phone()
            x.start()
            XCTAssertTrue(x.engine.open(message: "Hi"))
            x.bootstrap = off
            x.time.now += 400
            x.engine.background(); x.engine.foreground(); x.settle()
            XCTAssertEqual(x.available, [true, false])
            XCTAssertNil(x.engine.talk)
            XCTAssertFalse(x.engine.open(message: nil))
        }
    }

    func testInTheBackgroundItDoesNotLook() async {
        let x = Phone(awake: false)
        x.start()
        XCTAssertEqual(x.paths(), [])
        x.engine.foreground(); x.settle()
        XCTAssertEqual(x.paths(), ["/bootstrap"])
        // Back within the time the answer holds: not asked again.
        x.engine.background(); x.time.now += 200; x.engine.foreground(); x.settle()
        XCTAssertEqual(x.count("/bootstrap"), 1)
        x.engine.background(); x.time.now += 101; x.engine.foreground(); x.settle()
        XCTAssertEqual(x.count("/bootstrap"), 2)
    }

    func testTheEmailIsAskedOnceOfWhoeverHasNoName() async {
        let x = Phone()
        x.start(); _ = x.engine.open(message: "A question")
        XCTAssertEqual(x.engine.talk?.draft, "A question")
        XCTAssertTrue(x.engine.wantsEmail)
        XCTAssertFalse(x.engine.send("  \n "))
        XCTAssertFalse(x.engine.send("hello", email: "not an address"))
        XCTAssertEqual(x.count("/chat/messages"), 0)
        XCTAssertTrue(x.engine.send(" hello ", email: " a@b.example "))
        XCTAssertFalse(x.engine.wantsEmail)
        XCTAssertTrue(x.engine.send("more", email: "a@b.example"))
        x.settle()
        XCTAssertEqual(x.calls.filter { $0.path == "/chat/messages" }.map { $0["message"] }, [.string("hello"), .string("more")])
        XCTAssertEqual(x.calls.filter { $0.path == "/chat/messages" }.map { $0["email"] }, [.string("a@b.example"), nil])
        XCTAssertEqual(x.engine.talk?.draft, "")
        let named = Phone()
        named.engine.identify("user_1", userHash: nil, name: nil, email: nil, traits: nil)
        named.start()
        XCTAssertFalse(named.engine.wantsEmail)
    }

    func testANotificationOpensThatConversationAndNobodyElses() async {
        let x = Phone()
        x.start(); x.engine.send("hello"); x.settle()
        x.rows = [row("conversation-1"), row("conversation-2")]
        XCTAssertTrue(x.engine.open(message: nil, conversation: "conversation-2")); x.engine.see("conversation-2"); x.settle()
        XCTAssertEqual(x.last("/chat/thread")?["conversation"], .string("conversation-2"))
        _ = x.engine.open(message: nil, conversation: "of-somebody-else"); x.time.now += 60; x.engine.see("of-somebody-else"); x.settle()
        XCTAssertNil(x.engine.talk?.at)
        XCTAssertFalse(x.calls.contains { $0["conversation"] == .string("of-somebody-else") })
    }

    func testARefusedSignatureIsSaidOnceAndWithoutTheId() async {
        let x = Phone()
        x.bootstrap["identity"] = .object(["refused": .bool(true)])
        x.engine.identify("user_1", userHash: "wrong", name: nil, email: nil, traits: nil)
        x.start()
        XCTAssertEqual(x.warnings.count, 1)
        XCTAssertFalse(x.warnings[0].contains("user_1"))
    }

    func testAChangeOfUserWhileBootstrapIsAskedCounts() async {
        let x = Phone()
        x.engine.start(); x.time.pass()
        x.engine.identify("user_1", userHash: "abc", name: nil, email: nil, traits: nil)
        x.settle()
        XCTAssertEqual(x.calls.filter { $0.path == "/bootstrap" }.map { $0["userId"] }, [nil, .string("user_1")])
    }

    func testAStorageThatIsFullIsSaidAndTheChatWorksOn() async {
        let x = Phone()
        (x.file.full, x.vault.full) = (true, true)
        x.start(); x.engine.send("hello"); x.settle()
        XCTAssertEqual(x.engine.talk?.messages.map(\.state), [nil])
        XCTAssertFalse(x.warnings.isEmpty)
        XCTAssertFalse(x.warnings.joined().contains("hello"))
    }

    // ---- push -------------------------------------------------------------------------------------------------------

    func testTheDeviceIsRegisteredWithTheSecretAndAgainWhenItChanges() async {
        let x = Phone()
        x.engine.setPushToken("aabb")
        x.engine.start(); x.settle()
        XCTAssertEqual(x.count("/push/subscriptions"), 1)
        XCTAssertEqual(x.last("/push/subscriptions")?["endpoint"], .string("aabb"))
        XCTAssertEqual(x.last("/push/subscriptions")?["language"], .string("en-GB"))
        XCTAssertNil(x.last("/push/subscriptions")?["chatToken"])
        x.engine.send("hello"); x.settle()
        XCTAssertEqual(x.count("/push/subscriptions"), 2)
        let token = x.last("/chat/messages")!["token"]
        XCTAssertEqual(x.last("/push/subscriptions")?["chatToken"], token)
        x.engine.setPushToken("aabb"); x.settle()
        XCTAssertEqual(x.count("/push/subscriptions"), 2)
        x.engine.identify("user_1", userHash: "abc", name: nil, email: nil, traits: nil); x.settle()
        XCTAssertEqual(x.last("/push/subscriptions")?["userId"], .string("user_1"))
        XCTAssertEqual(x.last("/push/subscriptions")?["chatToken"], token)
        XCTAssertEqual(x.count("/push/unsubscribe"), 0)
    }

    func testAfterSigningOutTheDeviceIsNobodysAlsoWhenThereWasNoConnection() async {
        let x = Phone()
        x.engine.identify("user_1", userHash: "abc", name: nil, email: nil, traits: nil)
        x.engine.setPushToken("aabb")
        x.start(); x.engine.send("hello"); x.settle()
        x.calls = []
        x.statuses["/push/unsubscribe"] = 0
        x.engine.logout(); x.settle()
        XCTAssertEqual(x.count("/push/unsubscribe"), 1)
        XCTAssertEqual(x.count("/push/subscriptions"), 0)
        // The app is started again before it worked.
        let next = Phone(file: x.file, vault: x.vault)
        next.start()
        XCTAssertEqual(next.paths().filter { $0.hasPrefix("/push") }, ["/push/unsubscribe", "/push/subscriptions"])
        XCTAssertNil(next.last("/push/subscriptions")?["userId"])
        XCTAssertNil(next.last("/push/subscriptions")?["chatToken"])
    }

    func testSignedInAgainAtOnceTheDeviceIsTheirsAgain() async {
        let x = Phone()
        x.engine.identify("user_1", userHash: "abc", name: nil, email: nil, traits: nil)
        x.engine.setPushToken("aabb"); x.start()
        x.calls = []
        x.engine.logout()
        x.engine.identify("user_1", userHash: "abc", name: nil, email: nil, traits: nil); x.settle()
        XCTAssertEqual(x.paths().filter { $0.hasPrefix("/push") }, ["/push/unsubscribe", "/push/subscriptions"])
        XCTAssertEqual(x.last("/push/subscriptions")?["userId"], .string("user_1"))
    }

    func testNoPushInThisWorkspaceIsNoErrorAndNotAskedAgain() async {
        let x = Phone()
        x.statuses["/push/subscriptions"] = 403
        x.engine.setPushToken("aabb"); x.start()
        x.engine.send("hello"); x.settle()
        XCTAssertEqual(x.count("/push/subscriptions"), 1)
        XCTAssertEqual(x.warnings, [])
        x.engine.setPushToken(nil); x.settle()
        XCTAssertEqual(x.last("/push/unsubscribe")?["endpoint"], .string("aabb"))
        XCTAssertEqual(Phone(file: x.file, vault: x.vault).engine.unread, 0)
    }

    func testAPushRegistrationThatDidNotArriveIsTriedAgain() async {
        let x = Phone()
        x.statuses["/push/subscriptions"] = 503
        x.engine.setPushToken("aabb"); x.start()
        XCTAssertEqual(x.time.waiting, [5_000])
        x.statuses["/push/subscriptions"] = 200
        x.settle(5_000)
        XCTAssertEqual(x.count("/push/subscriptions"), 2)
        XCTAssertEqual(x.time.waiting, [])
    }
}
