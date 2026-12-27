import XCTest
@testable import ZipLoggerChatCore

/// The tests of the browser's conversations.js (sdk_browser/test/engage.test.mjs, "the chat's store"), one for one.
@MainActor final class ConversationsTests: XCTestCase {
    func testAVisitorWhoNeverWroteCostsNoRequestAndTheFirstMessageMakesTheSecret() async {
        var n = 0
        let x = Rig { path, b in
            if path == "messages" { n += 1; return saved(b, n) }
            return path == "conversations" ? none : ok(["conversation": row(b["conversation"]!.text!), "messages": .array([]), "more": .bool(false)])
        }
        x.c.soon(0); x.pass()
        XCTAssertEqual(x.calls.count, 0)
        XCTAssertEqual(x.time.waiting, [])
        x.c.send("one"); x.c.send("two", email: "a@b.co")
        XCTAssertEqual(x.states, ["one sending", "two sending"])
        x.settle()
        XCTAssertEqual(x.sent.map { $0["message"] }, [.string("one"), .string("two")])
        XCTAssertEqual(x.sent.map { $0["start"] }, [.bool(true), .bool(false)])
        XCTAssertEqual(x.sent.map { $0["email"] }, [nil, .string("a@b.co")])
        XCTAssertEqual(Set(x.sent.compactMap { $0["token"]?.text }).count, 1)
        XCTAssertNotNil(x.sent[0]["token"]?.text?.range(of: "^[A-Za-z0-9]{32,128}$", options: .regularExpression))
        XCTAssertEqual(x.states, ["one sent", "two sent"])
    }

    func testAMessageIsTriedAgainWithTheSameIdAndNothingOvertakesIt() async {
        var up = false
        let x = Rig { path, b in path != "messages" ? none : up ? saved(b, b["message"] == .string("one") ? 1 : 2) : Answer(status: 0) }
        x.c.send("one"); x.c.send("two")
        x.settle()
        XCTAssertEqual(x.pass(), [2_000])
        XCTAssertEqual(x.pass(), [6_000])
        XCTAssertEqual(x.states, ["one failed", "two failed"])
        XCTAssertEqual(x.calls.map { $0["message"] }, [.string("one"), .string("one"), .string("one")])
        XCTAssertEqual(Set(x.calls.compactMap { $0["id"]?.text }).count, 1)
        up = true
        for m in x.c.messages { x.c.again(m.id) }
        x.settle()
        XCTAssertEqual(x.states, ["one sent", "two sent"])
    }

    func testAShort429IsWaitedForAndALongOneIsNot() async {
        var wait: Int? = 9_000
        let x = Rig { path, _ in path == "messages" ? Answer(status: 429, data: .null, retryAfterMs: wait) : none }
        x.send("one")
        XCTAssertEqual(x.time.waiting, [9_000])
        wait = 60_000
        x.pass()
        XCTAssertEqual(x.states, ["one failed"])
        wait = nil
        x.c.again(x.c.messages[0].id); x.settle()
        XCTAssertEqual(x.states, ["one failed"])
    }

    func testWrittenJustBeforeTheAppWasKilledIsSentByTheNextStartOnce() async {
        let file = FakeKeeper(), vault = FakeKeeper()
        let memory = { Memory(file: file, vault: vault, newId: { "never-used-id" })! }
        let first = Rig(memory: Memory(file: file, vault: vault, newId: { "anonymous-1" })!) { _, _ in nil }
        first.c.send("bye"); first.c.write("and more")
        // The visitor who has a name now is the same one.
        let copy = Memory(file: FakeKeeper(file.data), vault: FakeKeeper(vault.data), newId: { "never-used-id" })!
        XCTAssertEqual(Rig(user: "dana", memory: copy) { _, _ in nil }.c.messages.map(\.text), ["bye"])
        let next = Rig(memory: memory()) { path, b in path == "messages" ? saved(b) : none }
        XCTAssertEqual(next.states, ["bye sending"])
        XCTAssertEqual(next.c.draft, "and more")
        next.c.flush(); next.settle()
        XCTAssertEqual(next.states, ["bye sent"])
        XCTAssertEqual(next.sent.map { $0["id"] }, [first.sent[0]["id"]])
        XCTAssertEqual(next.sent.map { $0["token"] }, [first.sent[0]["token"]])
        // For somebody else on the same device it is not there.
        let device = Memory(file: FakeKeeper(), vault: FakeKeeper(), newId: { "anonymous-2" })!
        let dana = Rig(user: "dana", memory: device) { _, _ in nil }
        dana.c.send("mine")
        for user in ["gil", nil] { XCTAssertEqual(Rig(user: user, memory: device) { _, _ in nil }.c.messages, []) }
    }

    func testADeletedConversationWhatIsWrittenNextStartsAnotherOne() async {
        for status in [404, 409] {
            let x = Rig { path, b in
                if path == "messages" { return b["start"] == .bool(true) ? saved(b) : Answer(status: status, data: .null) }
                return path == "conversations" ? ok(["conversations": .array([row("old-one")])]) : ok(["conversation": row("old-one"), "messages": .array([]), "more": .bool(false)])
            }
            _ = x.c.secret(make: true); x.look(); x.c.open("old-one")
            x.send("Hello?")
            XCTAssertEqual(x.sent.map { $0["start"] }, [.bool(false), .bool(true)])
            XCTAssertEqual(x.sent[0]["conversation"], .string("old-one"))
            XCTAssertNotEqual(x.sent[1]["conversation"], .string("old-one"))
            XCTAssertEqual(x.sent[0]["id"], x.sent[1]["id"])
            XCTAssertEqual(x.c.at, x.sent[1]["conversation"]?.text)
            XCTAssertEqual(x.c.rows.contains { $0.id == "old-one" }, status == 409)
        }
    }

    func testWhatIsMovedOnceIsNotMovedForever() async {
        let x = Rig { path, _ in path == "messages" ? Answer(status: 404, data: .null) : none }
        x.send("one")
        XCTAssertEqual(x.sent.count, 2)
        XCTAssertEqual(x.states, ["one failed"])
    }

    func testEachPersonHasTheirOwnSecretAndWhatWasWrittenBeforeSigningInComesAlong() async {
        let x = Rig { path, b in path == "messages" ? saved(b) : none }
        x.send("hi")
        let anonymous = x.calls[0]["token"]!.text!
        x.user = "dana"; x.c.reset()
        XCTAssertEqual(x.c.secret(make: false)?.token, anonymous)
        XCTAssertNil(x.c.secret(make: false)?.earlier)
        // Somebody else on this device starts with nothing.
        x.user = "gil"; x.c.reset()
        XCTAssertNil(x.c.secret(make: false))
        // Dana wrote again before signing in: her secret stays, the other is handed over once.
        x.user = nil; x.c.reset()
        x.send("me again")
        let second = x.calls.last!["token"]!.text!
        XCTAssertNotEqual(second, anonymous)
        x.user = "dana"; x.c.reset()
        x.look()
        XCTAssertEqual(x.calls.last?["token"], .string(anonymous))
        XCTAssertEqual(x.calls.last?["earlier"], .string(second))
        XCTAssertEqual(x.c.secret(make: false)?.token, anonymous)
        XCTAssertNil(x.c.secret(make: false)?.earlier)
    }

    func testADraftFromBeforeSigningInIsNotLeftForTheNextPerson() async {
        let file = FakeKeeper(), vault = FakeKeeper()
        let memory = { Memory(file: file, vault: vault, newId: { "an-id" })! }
        let x = Rig(memory: memory()) { _, _ in none }
        x.c.write("half a sen")
        x.user = "dana"; x.c.reset()
        XCTAssertEqual(x.c.draft, "half a sen")
        // Dana writes nothing and signs out, now or after the app was started again.
        x.user = nil; x.c.reset()
        XCTAssertEqual(x.c.draft, "")
        for next in [nil, "gil"] { XCTAssertEqual(Rig(user: next, memory: memory()) { _, _ in none }.c.draft, "", next ?? "nobody") }
        XCTAssertEqual(Rig(user: "dana", memory: memory()) { _, _ in none }.c.draft, "half a sen")
    }

    func testHowOftenItLooks() async {
        var status = 200
        let x = Rig { path, b in
            if status != 200 { return Answer(status: status, data: .null) }
            return path == "conversations" ? ok(["conversations": .array([row("c1")])]) : ok(["conversation": row("c1"), "messages": .array(b["after"] != nil ? [] : [msg(1, "m1", "visitor", "x")]), "more": .bool(false)])
        }
        _ = x.c.secret(make: true); x.c.open("c1"); x.time.pass(); x.settle()
        XCTAssertEqual(x.time.waiting, [4_000])
        x.pass()
        XCTAssertEqual(x.calls.map(\.path), ["conversations", "thread", "thread"])
        XCTAssertEqual(x.calls.map { $0["after"] }, [nil, nil, .int(1)])
        x.open = false; x.pass(); XCTAssertEqual(x.time.waiting, [30_000])
        x.time.now += 5 * 3_600; x.pass(); XCTAssertEqual(x.time.waiting, [120_000])
        x.time.now += 30 * 86_400; x.pass(); XCTAssertEqual(x.time.waiting, [])
        x.open = true
        status = 503; x.look(); XCTAssertEqual(x.time.waiting, [5_000]); x.pass(); XCTAssertEqual(x.time.waiting, [10_000])
        status = 403; x.pass(); XCTAssertEqual(x.time.waiting, [900_000])
        status = 200; x.awake = false; x.pass(); XCTAssertEqual(x.time.waiting, [])
        x.awake = true; x.c.begin(); x.look(); XCTAssertEqual(x.time.waiting, [10_000])
    }

    func testAnAnswerIsToldOnce() async {
        var unread = 0
        var messages = [(1, msg(1, "m1", "visitor", "x"))]
        let x = Rig { path, b in
            path == "conversations" ? ok(["conversations": .array([row("c1", unread: unread)])])
                : ok(["conversation": row("c1"), "messages": .array(messages.filter { $0.0 > b["after"]?.whole ?? 0 }.map(\.1)), "more": .bool(false)])
        }
        _ = x.c.secret(make: true); x.open = false; x.c.open("c1"); x.time.pass(); x.settle()
        XCTAssertNil(x.arrived)
        unread = 1; x.look(); XCTAssertEqual(x.arrived, "c1"); XCTAssertEqual(x.c.unread, 1)
        x.arrived = nil; x.look(); XCTAssertNil(x.arrived)
        messages.append((3, msg(3, "m3", "team", "y")))
        x.open = true; x.look()
        XCTAssertEqual(x.c.unread, 0); XCTAssertNil(x.arrived)
        unread = 0
        messages.append((4, msg(4, "m4", "team", "z"))); x.look()
        XCTAssertEqual(x.arrived, "c1")
        XCTAssertEqual(x.c.messages.map(\.n), [1, 3, 4])
    }

    /// What VoiceOver reads. The list often knows of an answer first, and then the words of the one before are the last ones here.
    func testTheWordsOfAnAnswerAreToldWhenTheyAreHereAndOnlyTheNewOnes() async {
        var unread = 0
        var messages = [(1, msg(1, "m1", "visitor", "x")), (2, msg(2, "m2", "team", "the one before"))]
        let x = Rig { path, b in
            path == "conversations" ? ok(["conversations": .array([row("c1", unread: unread)])])
                : ok(["conversation": row("c1"), "messages": .array(messages.filter { $0.0 > b["after"]?.whole ?? 0 }.map(\.1)), "more": .bool(false)])
        }
        var told: [String] = []
        x.c.came = { told.append("\($0): \($1.map(\.text).joined(separator: ", "))") }
        _ = x.c.secret(make: true); x.c.open("c1"); x.time.pass(); x.settle()
        XCTAssertEqual(x.c.messages.map(\.n), [1, 2])
        XCTAssertEqual(told, [], "what was there when it was opened is not news")
        // The list and the thread in one look, and the list says it first.
        messages += [(3, msg(3, "m3", "team", "new")), (4, msg(4, "m4", "visitor", "from another device")), (5, msg(5, "m5", "team", "and more"))]
        unread = 2; x.time.now += 31; x.look()
        XCTAssertEqual(x.arrived, "c1")
        XCTAssertEqual(told, ["c1: new, and more"])
        unread = 0; x.look(); x.time.now += 31; x.look()
        XCTAssertEqual(told.count, 1)
    }

    func testAnAnswerSavedJustBeforeTheVisitorsMessageIsStillFetched() async {
        var messages = [(1, msg(1, "m1", "visitor", "x"))]
        let x = Rig { path, b in
            if path == "conversations" { return ok(["conversations": .array([row("c1")])]) }
            if path == "thread" { return ok(["conversation": row("c1"), "messages": .array(messages.filter { $0.0 > b["after"]?.whole ?? 0 }.map(\.1)), "more": .bool(false)]) }
            let mine = msg(3, b["id"]!.text!, "visitor", b["message"]!.text!)
            messages.append((3, mine))
            return ok(["conversation": row("c1", unread: 1), "message": mine])
        }
        var told: [Message] = []
        x.c.came = { told += $1 }
        _ = x.c.secret(make: true); x.c.open("c1"); x.time.pass(); x.settle()
        messages.append((2, msg(2, "m2", "team", "y")))
        x.send("me too")
        XCTAssertEqual(x.arrived, "c1")
        XCTAssertEqual(told, [])
        x.look()
        XCTAssertEqual(told.map(\.text), ["y"])
        XCTAssertEqual(x.c.messages.map(\.n), [1, 2, 3])
    }

    func testSomebodySignsInWhileARequestIsOnItsWay() async {
        var hold = true
        let x = Rig { path, b in if path == "messages" { return saved(b) }; if hold { hold = false; return nil }; return none }
        _ = x.c.secret(make: true)
        x.c.look()
        x.user = "dana"; x.c.reset(); x.c.soon(300); x.pass()
        x.held[0](none); x.settle()
        XCTAssertEqual(x.time.waiting, [0])
        x.pass()
        XCTAssertEqual(x.time.waiting.count, 1)

        let stuck = Rig { _, _ in nil }
        stuck.c.send("bye")
        let next = Rig(user: "dana", memory: stuck.memory) { path, b in path == "messages" ? saved(b) : none }
        next.c.flush(); next.settle()
        XCTAssertEqual(next.states, ["bye sent"])
    }

    func testAnAnswerForTheOneBeforeChangesNothing() async {
        let x = Rig { _, _ in nil }
        x.user = "dana"; x.c.reset()
        x.c.send("secret of dana")
        let body = x.calls[0].body
        x.user = "gil"; x.c.reset()
        x.c.write("gil writes")
        x.held[0](saved(body)); x.settle()
        XCTAssertEqual(x.c.messages, [])
        XCTAssertEqual(x.c.rows, [])
        XCTAssertEqual(x.c.draft, "gil writes")
        // And what gil sends does not wait for it.
        x.handle = { path, b in path == "messages" ? saved(b) : none }
        x.send("hi")
        XCTAssertEqual(x.states, ["hi sent"])
    }

    func testAListThatWasOnItsWayWhenAConversationStartedDoesNotTakeItAway() async {
        let x = Rig { path, b in path == "messages" ? saved(b) : nil }
        _ = x.c.secret(make: true)
        x.c.look()
        x.send("new here")
        x.held[0](none); x.settle()
        XCTAssertEqual(x.c.messages.map(\.text), ["new here"])
        XCTAssertNotNil(x.c.at)
    }

    func testAnAnswerThatBreaksOffIsAnAnswerThatDidNotCome() async {
        for answer in [Answer(status: 200, data: nil), Answer(status: 200, data: .null), ok([:])] {
            var broken = true
            let x = Rig { path, b in broken ? answer : path == "messages" ? saved(b) : none }
            _ = x.c.secret(make: true)
            x.look()
            XCTAssertEqual(x.time.waiting, [5_000])
            x.send("one"); x.pass(); x.pass()
            XCTAssertEqual(x.states, ["one failed"])
            broken = false; x.c.again(x.c.messages[0].id); x.settle()
            XCTAssertEqual(x.states, ["one sent"])
        }
    }

    func testEarlierMessagesAndSeveralPages() async {
        // 120 messages, 50 at a time.
        let all = (1...120).map { ($0, msg($0, "m\($0)", "team", "t")) }
        let x = Rig { path, b in
            if path == "conversations" { return ok(["conversations": .array([row("c1")])]) }
            var page = all
            var more = false
            if let after = b["after"]?.whole { page = page.filter { $0.0 > after }; more = page.count > 50; page = Array(page.prefix(50)) }
            else { if let before = b["before"]?.whole { page = page.filter { $0.0 < before } }; more = page.count > 50; page = Array(page.suffix(50)) }
            return ok(["conversation": row("c1"), "messages": .array(page.map(\.1)), "more": .bool(more)])
        }
        _ = x.c.secret(make: true); x.c.open("c1"); x.time.pass(); x.settle()
        XCTAssertEqual(x.c.messages.first?.n, 71)
        XCTAssertTrue(x.c.more)
        x.c.older(); x.settle()
        x.c.older(); x.settle()
        XCTAssertEqual(x.c.messages.map(\.n), all.map(\.0))
        XCTAssertFalse(x.c.more)
        XCTAssertEqual(x.calls.last?["read"], .bool(false))
    }

    func testOneWhoseAnswerWasLostIsShownOnce() async {
        var id = ""
        let x = Rig { path, b in
            if path == "messages" { id = b["id"]!.text!; return Answer(status: 0) }
            return path == "conversations" ? ok(["conversations": .array([row("c1")])]) : ok(["conversation": row("c1"), "messages": .array(id.isEmpty ? [] : [msg(1, id, "visitor", "one")]), "more": .bool(false)])
        }
        _ = x.c.secret(make: true); x.c.open("c1"); x.look()
        x.send("one")
        x.look()
        XCTAssertEqual(x.states, ["one sent"])
    }
}
