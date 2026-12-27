import Foundation

/// Time and chance, so that tests can decide them.
@MainActor package struct Clock {
    package typealias Cancel = @MainActor () -> Void
    package var now: () -> Date
    package var later: (_ ms: Int, _ fn: @escaping @MainActor () -> Void) -> Cancel
    package var newId: () -> String

    package init(now: @escaping () -> Date, later: @escaping (Int, @escaping @MainActor () -> Void) -> Cancel, newId: @escaping () -> String) {
        (self.now, self.later, self.newId) = (now, later, newId)
    }

    package static let real = Clock(now: { Date() }, later: { ms, fn in
        let item = DispatchWorkItem { MainActor.assumeIsolated { fn() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms), execute: item)
        return { item.cancel() }
    }, newId: { UUID().uuidString.lowercased() })
}

/// What the chat knows and says to ZipLogger, without anything on the screen: the conversations of whoever is there, what is still
/// being sent, and when to look for answers. The same as sdk_browser/engage/conversations.js, and its tests are the same too.
///
/// A conversation is read back with a secret this device made, never with a user id: that is only what an app claims.
@MainActor package final class Conversations {
    package struct Who { package var key: String?; package var verified: Bool; package init(key: String?, verified: Bool) { (self.key, self.verified) = (key, verified) } }
    package struct Screen { package var open: Bool; package var seeing: String?; package var awake: Bool; package init(open: Bool, seeing: String?, awake: Bool) { (self.open, self.seeing, self.awake) = (open, seeing, awake) } }
    package typealias Post = @MainActor (_ path: String, _ body: [String: JSON], _ done: @escaping @MainActor (Answer) -> Void) -> Void
    private struct Thread { var messages: [Message] = []; var more = false; var read: Int? }

    private static let retryMs = [2_000, 6_000]
    private static let day: TimeInterval = 86_400

    private let memory: Memory, clock: Clock, post: Post
    private let who: () -> Who
    private let screen: () -> Screen
    package var changed: () -> Void = {}
    package var arrived: (Conversation) -> Void = { _ in }
    /// The team's messages that just came into a conversation that was read before. `arrived` can be earlier: the list knows of an
    /// answer before its words are here.
    package var came: (_ conversation: String, _ answers: [Message]) -> Void = { _, _ in }
    package var secretChanged: () -> Void = {}

    package private(set) var rows: [Conversation] = []
    package private(set) var at: String?
    package private(set) var draft = ""
    private(set) var unsent: [Unsent] = []
    private var threads: [String: Thread] = [:]
    private var generation = 0
    private var listedAt: Date?
    private var sending = false
    private var looking = false
    private var lookAgain = false
    private var failures = 0
    private var delivered = 0
    private var stopped = false
    private var timer: Clock.Cancel?

    package init(memory: Memory, clock: Clock, who: @escaping () -> Who, screen: @escaping () -> Screen, post: @escaping Post) {
        (self.memory, self.clock, self.who, self.screen, self.post) = (memory, clock, who, screen, post)
        reset()
    }

    /// Whoever is there now has other conversations.
    package func reset() {
        generation += 1
        timer?()
        timer = nil
        rows = []
        threads = [:]
        listedAt = nil
        sending = false
        // Also the visitor who had no name until now: what they have open, and are writing, stays.
        let mine = memory.state.tab.flatMap { $0.who == who().key || $0.who == nil ? $0 : nil }
        at = mine?.at
        draft = mine?.draft ?? ""
        unsent = mine?.unsent ?? []
        for m in unsent { (m.state, m.tries) = (.sending, 0) }
        // From now on it is theirs, also when they write nothing: whoever comes after them does not get it.
        if let mine, mine.who != who().key { keep() }
    }

    private func keep() {
        memory.state.tab = .init(who: who().key, at: at, draft: draft, unsent: unsent)
        memory.save()
    }

    // ---- the secret -------------------------------------------------------------------------------------------------

    /// The secret of whoever is there, made when it is needed. What was written before signing in comes along (`earlier`).
    package func secret(make: Bool) -> (token: String, earlier: String?)? {
        let key = who().key ?? ""
        if !key.isEmpty, memory.token(key) == nil, let nobodys = memory.token("") {
            memory.setToken(key, nobodys)
            memory.setToken("", nil)
            secretChanged()
        }
        if memory.token(key) == nil {
            guard make else { return nil }
            memory.setToken(key, String((clock.newId() + clock.newId()).unicodeScalars.filter { $0.isASCII && $0.properties.isAlphabetic || ("0"..."9").contains($0) }.map(Character.init)))
            secretChanged()
        }
        return memory.token(key).map { ($0, key.isEmpty ? nil : memory.token("")) }
    }

    /// Whether there can be anything to read: a visitor who never wrote costs no request.
    func known() -> Bool { secret(make: false) != nil || who().verified }

    private func ask(_ path: String, _ body: [String: JSON], _ done: @escaping @MainActor (Answer) -> Void) {
        guard let secret = secret(make: true) else { done(Answer(status: 0)); return }
        var body = body
        body["token"] = .string(secret.token)
        body.put("earlier", secret.earlier)
        post("/chat/\(path)", body) { [weak self] r in
            if r.ok, let self, let earlier = secret.earlier, self.memory.token("") == earlier { self.memory.setToken("", nil) }
            // The connection went away in the middle of the answer.
            done((200..<300).contains(r.status) && !r.ok ? Answer(status: 0) : r)
        }
    }

    // ---- what the chat shows ----------------------------------------------------------------------------------------

    package var unread: Int { rows.reduce(0) { $0 + $1.unread } }
    package var more: Bool { at.flatMap { threads[$0]?.more } ?? false }
    package var messages: [Message] {
        let sent = at.flatMap { threads[$0]?.messages } ?? []
        let have = Set(sent.map(\.id))
        // One can be there already while its answer was lost: it is shown once.
        return sent + unsent.filter { $0.conversation == at && !have.contains($0.id) }.map { Message(n: nil, id: $0.id, mine: true, text: $0.text, at: $0.at, state: $0.state) }
    }

    package func open(_ id: String) {
        // From a notification: the list does not know it yet.
        if !rows.contains(where: { $0.id == id }) { listedAt = nil }
        at = id
        keep()
        changed()
        soon(0)
    }
    /// A new one. ZipLogger hears of it with the first message.
    package func begin() { at = nil; keep(); changed() }
    package func write(_ text: String) { if text != draft { draft = text; keep() } }

    package func send(_ text: String, email: String? = nil) {
        let conversation = at ?? clock.newId()
        at = conversation
        unsent.append(Unsent(id: clock.newId(), conversation: conversation, text: text, email: email, at: ChatTime.text(clock.now())))
        draft = ""
        keep()
        changed()
        flush()
    }

    package func again(_ id: String) {
        guard let m = unsent.first(where: { $0.id == id }) else { return }
        (m.state, m.tries) = (.sending, 0)
        changed()
        flush()
    }

    /// One after the other, so they arrive in the order they were written.
    package func flush() {
        guard !sending else { return }
        sending = true
        deliver(generation)
    }

    private func deliver(_ mine: Int) {
        guard let m = unsent.first(where: { $0.state == .sending }) else { sending = false; return }
        let start = !rows.contains { $0.id == m.conversation }
        var body: [String: JSON] = ["conversation": .string(m.conversation), "start": .bool(start), "id": .string(m.id), "message": .string(m.text)]
        body.put("email", m.email)
        ask("messages", body) { [weak self] r in
            // After a change of user, somebody else is there with their own.
            guard let self, mine == self.generation else { return }
            self.answered(m, r)
        }
    }

    private func answered(_ m: Unsent, _ r: Answer) {
        let mine = generation
        if r.ok, let row = Conversation(r.data?["conversation"]), let message = Message(r.data?["message"]) {
            delivered += 1
            unsent.removeAll { $0 === m }
            note(row)
            // Of a new one, the first page is read as a whole: the campaign it answers stands before it.
            _ = merge(m.conversation, [message])
            failures = 0
            keep()
            changed()
            soon(500)
            deliver(mine)
            return
        }
        // Deleted by the team, or full: what the visitor wrote starts a new one.
        if r.status == 404 || r.status == 409, !m.moved {
            let old = m.conversation, next = clock.newId()
            for x in unsent where x.conversation == old { (x.conversation, x.moved) = (next, true) }
            if at == old || at == nil { at = next }
            if r.status == 404 { forget(old) }
            keep()
            changed()
            deliver(mine)
            return
        }
        let passing = r.status == 0 || r.ok || r.status >= 500 || (r.status == 429 && r.retryAfterMs.map { $0 <= 10_000 } == true)
        if passing, m.tries < Self.retryMs.count {
            let wait = max(Self.retryMs[m.tries], r.retryAfterMs ?? 0)
            m.tries += 1
            _ = clock.later(wait) { [weak self] in
                guard let self, mine == self.generation else { return }
                self.deliver(mine)
            }
            return
        }
        // The ones after it would arrive without it: they wait for the visitor too.
        for x in unsent where x.conversation == m.conversation { x.state = .failed }
        keep()
        changed()
        deliver(mine)
    }

    // ---- looking for answers ----------------------------------------------------------------------------------------

    private func note(_ c: Conversation) {
        let had = rows.first { $0.id == c.id }
        rows = ([c] + rows.filter { $0.id != c.id }).enumerated().sorted { ($1.element.last, $0.offset) < ($0.element.last, $1.offset) }.map(\.element)
        if let had, c.unread > had.unread { arrived(c) }
    }

    private func forget(_ id: String) {
        rows.removeAll { $0.id == id }
        threads[id] = nil
        if at == id { at = nil; keep() }
    }

    private func merge(_ id: String, _ messages: [Message]) -> [Message] {
        var t = threads[id] ?? Thread()
        let have = Set(t.messages.map(\.id))
        let fresh = messages.filter { !have.contains($0.id) }
        if !fresh.isEmpty { t.messages = (t.messages + fresh).sorted { ($0.n ?? 0) < ($1.n ?? 0) } }
        threads[id] = t
        return fresh
    }

    package func soon(_ ms: Int) {
        timer?()
        timer = clock.later(ms) { [weak self] in self?.look() }
    }

    /// How long until the next look; nil = not before something happens.
    private func pause() -> Int? {
        let s = screen()
        guard s.awake, known() else { return nil }
        if failures > 0 { return backoffMs(failures) }
        if s.open { return at != nil ? 4_000 : 10_000 }
        guard let last = rows.first.map({ clock.now().timeIntervalSince($0.last) }) else { return nil }
        return last < Self.day / 24 ? 30_000 : last < 14 * Self.day ? 120_000 : nil
    }

    package func look() {
        guard !looking else { lookAgain = true; return }
        looking = true
        let mine = generation
        once(mine) { [weak self] r in
            guard let self else { return }
            self.looking = false
            if self.stopped { return }
            // Somebody else is there now, and this answer was not for them.
            if mine != self.generation { self.lookAgain = false; self.soon(0); return }
            self.failures = r.ok ? 0 : self.failures + 1
            let wait = self.lookAgain ? 0 : self.pause()
            self.lookAgain = false
            guard let wait else { return }
            // Refused for good (switched off, a key that ended): not every few seconds.
            self.soon(r.ok ? wait : max(wait, r.retryAfterMs ?? 0, r.refused ? 900_000 : 0))
        }
    }

    private static let fine = Answer(status: 200, data: .null)

    private func once(_ mine: Int, _ done: @escaping @MainActor (Answer) -> Void) {
        let s = screen()
        guard known(), s.awake else { done(Self.fine); return }
        let thread = { [weak self] (r: Answer) in
            guard let self, r.ok, mine == self.generation, s.open, let seeing = s.seeing, self.rows.contains(where: { $0.id == seeing }) else { done(r); return }
            self.lookAtThread(seeing, mine, done: done)
        }
        // The list while the chat is closed, and now and then for the other conversations; the thread while it is read.
        if !s.open || s.seeing == nil || listedAt.map({ clock.now().timeIntervalSince($0) > 30 }) ?? true { lookAtList(mine, thread) } else { thread(Self.fine) }
    }

    private func lookAtList(_ mine: Int, _ done: @escaping @MainActor (Answer) -> Void) {
        let before = delivered
        ask("conversations", [:]) { [weak self] r in
            guard let self, r.ok, mine == self.generation else { done(r); return }
            // Something was sent meanwhile, and a conversation it started may be missing here.
            if before != self.delivered { self.lookAgain = true; done(r); return }
            guard case .array(let list)? = r.data?["conversations"] else { done(Answer(status: 0)); return }
            let had = Dictionary(self.rows.map { ($0.id, $0.unread) }, uniquingKeysWith: { a, _ in a })
            let first = self.listedAt == nil
            self.rows = list.compactMap { Conversation($0) }
            for c in self.rows where !first || had[c.id] != nil { if c.unread > had[c.id] ?? 0 { self.arrived(c) } }
            self.listedAt = self.clock.now()
            if let at = self.at, !self.rows.contains(where: { $0.id == at }), !self.unsent.contains(where: { $0.conversation == at }) { self.forget(at) }
            self.changed()
            done(r)
        }
    }

    private func lookAtThread(_ id: String, _ mine: Int, before: Int? = nil, done: @escaping @MainActor (Answer) -> Void) {
        let t = threads[id]
        // Up to where nothing is missing. Not the last message: the visitor's own may have come after an answer nobody fetched yet.
        let whole = t?.read == nil
        let after = before != nil || whole ? nil : t?.read
        var body: [String: JSON] = ["conversation": .string(id), "read": .bool(before == nil)]
        if let after { body["after"] = .int(after) }
        if let before { body["before"] = .int(before) }
        ask("thread", body) { [weak self] r in
            guard let self, mine == self.generation else { done(r); return }
            if r.status == 404 { self.forget(id); self.changed(); done(Self.fine); return }
            guard r.ok else { done(r); return }
            guard let row = Conversation(r.data?["conversation"]), case .array(let list)? = r.data?["messages"] else { done(Answer(status: 0)); return }
            let messages = list.compactMap { Message($0) }
            let unread = self.rows.first { $0.id == id }?.unread ?? 0
            let newest = t?.read ?? t?.messages.last?.n ?? 0
            let more = r.data?["more"]?.flag ?? false
            let fresh = self.merge(id, messages)
            let read = max(self.threads[id]?.read ?? 0, messages.last?.n ?? 0)
            if before == nil { self.threads[id]?.read = read }
            if before != nil || whole { self.threads[id]?.more = more }
            self.rows = self.rows.map { $0.id == id ? row : $0 }
            // What the list called unread was told of already; what was there before this conversation was opened is not news.
            let answers = t != nil && before == nil ? fresh.filter { !$0.mine && ($0.n ?? 0) > newest } : []
            if unread == 0, !answers.isEmpty { self.arrived(row) }
            if !fresh.isEmpty || unread > 0 || before != nil { self.changed() }
            if !answers.isEmpty { self.came(id, answers) }
            // More than one page arrived since.
            if after != nil, more, !messages.isEmpty { self.lookAtThread(id, mine, done: done) } else { done(r) }
        }
    }

    package func older(_ done: @escaping @MainActor () -> Void = {}) {
        guard let at, let first = threads[at]?.messages.first?.n else { done(); return }
        lookAtThread(at, generation, before: first) { [weak self] _ in self?.changed(); done() }
    }

    package func stop() { stopped = true; generation += 1; timer?(); timer = nil }
}

/// 5 seconds, doubling, up to 5 minutes.
func backoffMs(_ failures: Int) -> Int { min(300_000, 5_000 << min(failures - 1, 10)) }
