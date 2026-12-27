import Foundation

/// Tells ZipLogger which device token belongs to whoever is there. What ties it to conversations is the chat's secret (`chatToken`):
/// a user id alone never makes a device get anybody's answers.
@MainActor final class PushDevice {
    private let memory: Memory, clock: Clock, post: Conversations.Post
    private let caller: () -> [String: JSON]
    private let chatToken: () -> String?
    private let language: () -> String?
    private let warn: (String) -> Void
    private var done: String?            // what was registered last, or refused for good
    private var refused = false          // no push in this workspace: not asked again before the next start
    private var busy = false
    private var failures = 0
    private var timer: Clock.Cancel?

    init(memory: Memory, clock: Clock, caller: @escaping () -> [String: JSON], chatToken: @escaping () -> String?, language: @escaping () -> String?, warn: @escaping (String) -> Void, post: @escaping Conversations.Post) {
        (self.memory, self.clock, self.caller, self.chatToken, self.language, self.warn, self.post) = (memory, clock, caller, chatToken, language, warn, post)
    }

    private var state: Memory.Push {
        get { memory.state.push ?? .init(token: nil, leaving: []) }
        set { memory.state.push = newValue; memory.save() }
    }

    func set(_ token: String?) {
        guard token != state.token else { sync(); return }
        var s = state
        if let old = s.token, token == nil { s.leaving.append(old) }
        if let token { s.leaving.removeAll { $0 == token } }
        s.token = token
        state = s
        sync()
    }

    /// Signed out: the token leaves whoever it was, and comes back as nobody's.
    func leave() {
        guard let token = state.token, !state.leaving.contains(token) else { return }
        state.leaving.append(token)
        sync()
    }

    /// Soon, so that an app that starts, signs in and gives its token makes one call of it.
    func sync(_ ms: Int = 300) {
        timer?()
        timer = clock.later(ms) { [weak self] in self?.run() }
    }

    func stop() { timer?(); timer = nil; busy = true }

    private func run() {
        guard !busy else { return }          // whoever is busy looks again
        let s = state
        if let old = s.leaving.first {
            call("/push/unsubscribe", ["endpoint": .string(old)]) { [weak self] in
                self?.state.leaving.removeAll { $0 == old }
                self?.done = nil          // also for whoever signed in again meanwhile
            }
            return
        }
        guard let token = s.token, !refused else { return }
        var body: [String: JSON] = ["endpoint": .string(token)]
        body.put("chatToken", chatToken())
        body.put("language", language())
        let signature = JSON.object(caller().merging(body) { _, new in new }).source
        guard signature != done else { return }
        call("/push/subscriptions", body) { [weak self] in self?.done = signature }
    }

    /// `settled`: it is done, or it was refused and saying it again changes nothing.
    private func call(_ path: String, _ body: [String: JSON], _ settled: @escaping () -> Void) {
        busy = true
        let registering = path == "/push/subscriptions"
        post(path, body) { [weak self] r in
            guard let self else { return }
            self.busy = false
            if r.ok || r.refused {
                self.failures = 0
                if registering, r.status == 403 { self.refused = true }
                else if r.refused { self.warn("ZipLogger refused \(path) (\(r.status)).") }
                settled()
                self.run()
                return
            }
            self.failures += 1
            self.sync(max(r.retryAfterMs ?? 0, backoffMs(self.failures)))
        }
    }
}
