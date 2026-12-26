import Foundation
import XCTest
@testable import ZipLoggerChatCore

@MainActor final class FakeKeeper: Keeper {
    var data: Data?, locked = false, full = false
    init(_ data: Data? = nil) { self.data = data }
    func load() -> Loaded { locked ? .locked : data.map(Loaded.data) ?? .nothing }
    func save(_ data: Data) -> Bool { if full { return false }; self.data = data; return true }
    func erase() { data = nil }
}

/// Time only passes when the test says so.
@MainActor final class FakeTime {
    var now = ChatTime.parse("2026-12-26T10:00:00Z")!
    private var timers: [(ms: Int, fn: @MainActor () -> Void)?] = []
    private var ids = 0
    lazy var clock = Clock(now: { [unowned self] in self.now }, later: { [unowned self] ms, fn in
        self.timers.append((ms, fn))
        let i = self.timers.count - 1
        return { self.timers[i] = nil }
    }, newId: { [unowned self] in self.ids += 1; return "id-\(String(format: "%04d", self.ids))-abcdefghijkl" })
    var waiting: [Int] { timers.compactMap { $0?.ms } }
    /// Runs what waits now, and says how long it would have waited.
    @discardableResult func pass() -> [Int] {
        pass(upTo: .max)
    }
    @discardableResult func pass(upTo ms: Int) -> [Int] {
        let now = timers.indices.filter { i in timers[i].map { $0.ms <= ms } ?? false }
        let due = now.compactMap { timers[$0] }
        for i in now { timers[i] = nil }
        for t in due { t.fn() }
        return due.map(\.ms)
    }
}

typealias Body = [String: JSON]
func ok(_ data: Body) -> Answer { Answer(status: 200, data: .object(data)) }
func row(_ id: String, unread: Int = 0, at: String = "2026-12-26T09:59:00Z") -> JSON {
    .object(["id": .string(id), "status": .string("open"), "unread": .int(unread), "lastFrom": .string("visitor"), "preview": .string("x"), "lastMessageAt": .string(at)])
}
func msg(_ n: Int, _ id: String, _ from: String, _ text: String) -> JSON { .object(["n": .int(n), "id": .string(id), "from": .string(from), "text": .string(text), "at": .string("2026-12-26T10:00:00Z")]) }
func saved(_ b: Body, _ n: Int = 1) -> Answer { ok(["conversation": row(b["conversation"]!.text!), "message": msg(n, b["id"]!.text!, "visitor", b["message"]!.text!)]) }
let none = ok(["conversations": .array([])])

/// A device with a server that answers what `handle` says; nil = it never answers. Answers come with `settle()`.
@MainActor final class Rig {
    struct Call { let path: String, body: Body; subscript(_ key: String) -> JSON? { body[key] } }
    var calls: [Call] = []
    var user: String?, verified = false, open = true, awake = true
    var arrived: String?
    let time = FakeTime()
    let memory: Memory
    private(set) var c: Conversations!
    private var answers: [() -> Void] = []
    var handle: (String, Body) -> Answer?
    /// Asks that `handle` left without an answer.
    var held: [(Answer) -> Void] = []

    init(user: String? = nil, memory: Memory? = nil, _ handle: @escaping (String, Body) -> Answer?) {
        (self.user, self.handle) = (user, handle)
        let time = self.time
        self.memory = memory ?? Memory(file: FakeKeeper(), vault: FakeKeeper(), newId: time.clock.newId)!
        c = Conversations(memory: self.memory, clock: time.clock, who: { [unowned self] in .init(key: self.user, verified: self.verified) },
                          screen: { [unowned self] in .init(open: self.open, seeing: self.open ? self.c?.at : nil, awake: self.awake) }) { [unowned self] path, body, done in
            let path = path.replacingOccurrences(of: "/chat/", with: "")
            self.calls.append(Call(path: path, body: body))
            if let r = self.handle(path, body) { self.answers.append { done(r) } } else { self.held.append { done($0) } }
        }
        c.arrived = { [unowned self] in self.arrived = $0.id }
    }

    func settle() { while !answers.isEmpty { answers.removeFirst()() } }
    @discardableResult func pass() -> [Int] { let ms = time.pass(); settle(); return ms }
    func look() { c.look(); settle() }
    func send(_ text: String) { c.send(text); settle() }
    var sent: [Call] { calls.filter { $0.path == "messages" } }
    var states: [String] { c.messages.map { "\($0.text) \($0.state?.rawValue ?? "sent")" } }
}
