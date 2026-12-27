import Foundation

/// Everything the chat is, but the screen: who is there, what the workspace switched on, the conversations, the push device.
/// Both looks draw what this says and tell it what the user does.
@MainActor package final class Engine {
    package struct Device {
        package var appVersion: String?
        package var language: () -> String?
        package var timeZone: () -> String?
        package init(appVersion: String?, language: @escaping () -> String?, timeZone: @escaping () -> String?) { (self.appVersion, self.language, self.timeZone) = (appVersion, language, timeZone) }
    }

    package let service: Service
    private let memory: Memory, clock: Clock, device: Device
    private let warn: (String) -> Void
    package let labels: Labels

    package private(set) var theme: JSON = .object([:])
    package private(set) var chat: ChatSettings?
    package private(set) var talk: Conversations?
    /// Goes up when the words in the box were changed by somebody other than the user.
    package private(set) var draftVersion = 0
    package private(set) var isOpen = false
    /// The conversation on the screen; nil for the list and for one that was not started yet.
    package private(set) var seeing: String?
    private var awake: Bool
    private var verified = false
    private var answeredFor: String?          // whom the last answer was for
    private var askedAt: Date?
    private var ttl: TimeInterval = 0
    private var asking = false
    private var askAgain = false
    private var failures = 0
    private var generation = 0
    private var refusalTold = false
    private var timer: Clock.Cancel?
    private var told = (unread: 0, available: false)
    private lazy var push = PushDevice(memory: memory, clock: clock, caller: { [weak self] in self?.caller() ?? [:] }, chatToken: { [weak self] in self?.chatToken() },
                                       language: device.language, warn: warn) { [weak self] path, body, done in self?.post(path, body, done) }

    /// Something either look draws is different.
    package var onChange: () -> Void = {}
    package var onUnread: (Int) -> Void = { _ in }
    package var onAvailable: (Bool) -> Void = { _ in }
    /// The team answered in the conversation that is read. Told once for each look at ZipLogger that found something.
    package var onAnswer: (_ conversation: String, _ answers: [Message]) -> Void = { _, _ in }

    package init(service: Service, memory: Memory, clock: Clock, device: Device, labels: Labels, awake: Bool, warn: @escaping (String) -> Void) {
        (self.service, self.memory, self.clock, self.device, self.labels, self.awake, self.warn) = (service, memory, clock, device, labels, awake, warn)
    }

    package func start() {
        if let kept = memory.state.config, kept.space == service.space { (theme, chat) = (kept.theme, kept.chat.map(ChatSettings.init)) }
        syncChat(first: true)
        askSoon(50)
        if memory.state.push != nil { push.sync() }
    }

    package func stop() {
        generation += 1
        timer?()
        talk?.stop()
        talk = nil
        push.stop()
        service.close()
        (onChange, onUnread, onAvailable, onAnswer) = ({}, { _ in }, { _ in }, { _, _ in })
    }

    package var isAvailable: Bool { chat != nil }
    package var unread: Int { talk?.unread ?? 0 }
    package var userId: String? { memory.state.userId }

    // ---- who ----------------------------------------------------------------------------------------------------------

    package func identify(_ userId: String, userHash: String?, name: String?, email: String?, traits: [String: Any]?) {
        let userId = ChatText.trimmed(userId)
        if userId.isEmpty { logout(); return }
        guard userId.utf16.count <= 200 else { warn("identify: a user id has at most 200 characters. The call is ignored."); return }
        var all: [String: JSON] = [:]
        if case .object(let own)? = traits.map(JSON.init(app:)) { all = own }
        all.put("name", name.map(ChatText.trimmed))
        all.put("email", email.map(ChatText.trimmed))
        let hash = userHash.map { ChatText.trimmed($0).lowercased() }.flatMap { $0.isEmpty ? nil : $0 }
        let traits: JSON? = all.isEmpty ? nil : .object(all)
        let same = memory.state.userId == userId
        if same, memory.state.traits == traits, memory.userHash == hash { return }
        if memory.state.userId != nil, !same { push.leave() }
        become(userId, hash, traits, same: same)
    }

    package func logout() {
        guard memory.state.userId != nil else { return }
        push.leave()
        become(nil, nil, nil, same: false)
    }

    private func become(_ userId: String?, _ hash: String?, _ traits: JSON?, same: Bool) {
        memory.state.userId = userId
        memory.state.traits = traits
        memory.userHash = hash
        memory.save()
        generation += 1
        if !same {
            verified = false
            seeing = nil
            talk?.reset()
            draftVersion += 1
            changed()
            talk?.soon(300)
            if talk?.unsent.isEmpty == false { talk?.flush() }
        }
        push.sync()
        askSoon(50)
    }

    private func caller() -> [String: JSON] {
        var c: [String: JSON] = ["anonymousId": .string(memory.state.anonymousId), "platform": .string("ios")]
        c.put("userId", memory.state.userId)
        if memory.state.userId != nil { c.put("userHash", memory.userHash) }
        c.put("appVersion", device.appVersion)
        return c
    }

    private func post(_ path: String, _ body: [String: JSON], _ done: @escaping @MainActor (Answer) -> Void) {
        service.post(path, caller().merging(body) { _, new in new }, done)
    }

    // ---- what the workspace switched on -------------------------------------------------------------------------------

    private func askSoon(_ ms: Int) {
        timer?()
        timer = clock.later(ms) { [weak self] in self?.ask() }
    }

    private func ask() {
        guard awake else { askedAt = nil; return }          // when the app comes back
        if asking { askAgain = true; return }
        asking = true
        let mine = generation
        var body: [String: JSON] = [:]
        body.put("language", device.language())
        body.put("timeZone", device.timeZone())
        body["traits"] = memory.state.traits
        post("/bootstrap", body) { [weak self] r in
            guard let self else { return }
            self.asking = false
            // Somebody else is there now, or what is known about them changed.
            if mine != self.generation || self.askAgain { self.askAgain = false; self.askSoon(0) }
            if mine == self.generation { self.answered(r) }
        }
    }

    private func answered(_ r: Answer) {
        guard r.ok, let d = r.data, case .bool(let enabled)? = d["enabled"] else {
            failures += 1
            askedAt = nil
            if awake { askSoon(r.refused ? 900_000 : max(r.retryAfterMs ?? 0, backoffMs(failures))) }
            if r.refused { warn("ZipLogger refused the app's key or address (\(r.status)).") }
            return
        }
        failures = 0
        askedAt = clock.now()
        ttl = d["incomplete"]?.flag == true ? 30 : max(30, d["ttlSeconds"]?.number ?? 300)
        if d["identity"]?["refused"]?.flag == true, !refusalTold {
            refusalTold = true
            warn("This workspace only accepts signed user ids, and the signature is missing or wrong. The user is treated as nobody. See identify(_:userHash:).")
        }
        let proven = d["identity"]?["verified"]?.flag == true
        let news = (proven && !verified) || answeredFor != (userId ?? "")
        verified = proven
        answeredFor = userId ?? ""
        if case .object? = d["theme"] { theme = d["theme"] ?? theme } else { theme = .object([:]) }
        if enabled, let on = d["chat"], case .object = on { chat = ChatSettings(on) } else { chat = nil }
        memory.state.config = .init(space: service.space, theme: theme, chat: chat?.json)
        memory.save()
        syncChat(first: news)
        changed()
    }

    private func syncChat(first: Bool) {
        guard chat != nil else { talk?.stop(); talk = nil; tell(); return }
        if let talk {
            // Whoever is proven to be somebody now may have conversations from another device.
            if first { talk.soon(0) }
            return
        }
        let talk = Conversations(memory: memory, clock: clock,
                                 who: { [weak self] in .init(key: self?.userId.map(ChatText.fingerprint), verified: self?.verified ?? false) },
                                 screen: { [weak self] in .init(open: self?.isOpen ?? false, seeing: self?.seeing, awake: self?.awake ?? false) }) { [weak self] path, body, done in
            self?.post(path, body) { r in
                // Switched off meanwhile, or the key ended: bootstrap says which.
                if r.status == 401 || r.status == 403, let self, self.askedAt.map({ self.clock.now().timeIntervalSince($0) > 60 }) ?? false { self.askSoon(0) }
                done(r)
            }
        }
        self.talk = talk
        talk.changed = { [weak self] in self?.changed() }
        talk.came = { [weak self] id, answers in self?.onAnswer(id, answers) }
        talk.secretChanged = { [weak self] in self?.push.sync() }
        if !talk.unsent.isEmpty { talk.flush() }
        talk.soon(0)
        tell()
    }

    private func chatToken() -> String? {
        if let talk { return talk.secret(make: false)?.token }
        return memory.token(userId.map(ChatText.fingerprint) ?? "")
    }

    private func changed() { tell(); onChange() }

    private func tell() {
        let now = (unread: unread, available: isAvailable)
        let before = told
        told = now
        if now.unread != before.unread { onUnread(now.unread) }
        if now.available != before.available { onAvailable(now.available) }
    }

    // ---- the app ------------------------------------------------------------------------------------------------------

    package func foreground() {
        guard !awake else { return }
        awake = true
        talk?.soon(0)
        if askedAt.map({ clock.now().timeIntervalSince($0) >= ttl }) ?? true { askSoon(0) }
    }

    package func background() { awake = false }

    package func setPushToken(_ token: String?) { push.set(token.flatMap { $0.isEmpty ? nil : $0 }) }

    // ---- the screen ---------------------------------------------------------------------------------------------------

    /// The chat is about to be shown. False when there is none.
    package func open(message: String?, conversation: String? = nil) -> Bool {
        guard chat != nil, let talk else { return false }
        if let conversation { talk.open(conversation) }
        else if talk.at == nil, talk.rows.count == 1, talk.unsent.isEmpty { talk.open(talk.rows[0].id) }
        if let message, !message.isEmpty { talk.write(ChatText.cut(message)); draftVersion += 1 }
        isOpen = true
        changed()
        talk.soon(0)
        return true
    }

    package func closed() {
        guard isOpen else { return }
        isOpen = false
        seeing = nil
        talk?.soon(1_000)
    }

    package func see(_ id: String?) {
        guard id != seeing else { return }
        seeing = id
        if isOpen { talk?.soon(0) }
    }

    /// Asked once, of somebody the app has not named, with their first message.
    package var wantsEmail: Bool { chat?.askEmail == true && userId == nil && talk?.messages.isEmpty != false }

    /// The words are checked here for both looks. False: there is nothing to send, or the address is not one.
    @discardableResult package func send(_ text: String, email: String? = nil) -> Bool {
        let text = ChatText.cut(ChatText.trimmed(text))
        let email = email.map(ChatText.trimmed).flatMap { $0.isEmpty ? nil : $0 }
        guard let talk, !text.isEmpty, email.map(ChatText.isEmail) ?? true else { return false }
        talk.send(text, email: wantsEmail ? email : nil)
        return true
    }
}
