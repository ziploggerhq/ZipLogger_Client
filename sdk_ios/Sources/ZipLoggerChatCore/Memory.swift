import Foundation

package enum Loaded { case data(Data), nothing, locked }

/// A place that keeps one piece of data: a file, or an item of the Keychain.
@MainActor package protocol Keeper: AnyObject {
    /// `locked`: there may be something, and it cannot be read now (the device was not unlocked since it was started).
    func load() -> Loaded
    func save(_ data: Data) -> Bool
    func erase()
}

/// What this device remembers. Without a working place to keep it, it is remembered until the app ends.
@MainActor package final class Memory {
    package struct State: Codable {
        package var anonymousId = ""
        package var userId: String?
        package var traits: JSON?
        package var tab: Tab?
        package var config: Config?
        package var push: Push?
    }
    /// What was open and is not finished: the conversation, the draft, and what is not sent yet.
    package struct Tab: Codable {
        /// The short name of the user it belongs to; nil = nobody was signed in.
        var who: String?
        var at: String?
        var draft: String
        var unsent: [Unsent]
    }
    /// The last good answer of bootstrap, for a start without a connection.
    package struct Config: Codable {
        /// Which workspace said it.
        var space: String
        var theme: JSON
        var chat: JSON?
    }
    package struct Push: Codable {
        var token: String?
        /// Tokens ZipLogger was not told yet to forget.
        var leaving: [String]
    }
    /// What opens conversations. In the Keychain, and nowhere else.
    struct Secrets: Codable {
        struct Token: Codable { var key: String, token: String }
        var tokens: [Token] = []
        var userHash: String?
    }

    package var state = State()
    private(set) var secrets = Secrets()
    private let file: Keeper, vault: Keeper
    private let warn: (String) -> Void

    /// nil while the device is locked.
    package init?(file: Keeper, vault: Keeper, newId: () -> String, warn: @escaping (String) -> Void = { _ in }) {
        (self.file, self.vault, self.warn) = (file, vault, warn)
        var secret: Data?
        switch vault.load() {
        case .locked: return nil
        case .data(let data): secret = data
        case .nothing: break
        }
        switch file.load() {
        case .locked: return nil
        case .data(let data): state = (try? JSONDecoder().decode(State.self, from: data)) ?? State()
        // The Keychain outlives an app that was deleted. Whoever installs it again starts anew.
        case .nothing: vault.erase(); secret = nil
        }
        if let secret { secrets = (try? JSONDecoder().decode(Secrets.self, from: secret)) ?? Secrets() }
        if state.anonymousId.isEmpty { state.anonymousId = newId(); save() }
    }

    package func save() {
        guard let data = try? JSONEncoder().encode(state), file.save(data) else { warn("What the chat remembers could not be saved on this device."); return }
    }

    private func saveSecrets() {
        guard let data = try? JSONEncoder().encode(secrets), vault.save(data) else { warn("The chat's secret could not be saved in the Keychain. Conversations will not open again after the app is restarted."); return }
    }

    // ---- secrets ------------------------------------------------------------------------------------------------------

    package var userHash: String? {
        get { secrets.userHash }
        set { if newValue != secrets.userHash { secrets.userHash = newValue; saveSecrets() } }
    }

    func token(_ key: String) -> String? { secrets.tokens.first { $0.key == key }?.token }

    /// Of at most five users, the ones made last; the one of nobody ("") besides.
    func setToken(_ key: String, _ token: String?) {
        secrets.tokens.removeAll { $0.key == key }
        if let token { secrets.tokens.append(.init(key: key, token: token)) }
        while secrets.tokens.filter({ !$0.key.isEmpty }).count > 5, let i = secrets.tokens.firstIndex(where: { !$0.key.isEmpty }) { secrets.tokens.remove(at: i) }
        saveSecrets()
    }
}

/// A file only this app can read, not in backups, and readable after the first unlock.
@MainActor package final class FileKeeper: Keeper {
    private let url: URL
    package init(_ url: URL) { self.url = url }

    package func load() -> Loaded {
        do { return .data(try Data(contentsOf: url)) } catch { return FileManager.default.fileExists(atPath: url.path) ? .locked : .nothing }
    }

    package func save(_ data: Data) -> Bool {
        do {
            var folder = url.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            #if canImport(Darwin)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            #endif
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: url, options: .atomic)
            #endif
            return true
        } catch { return false }
    }

    package func erase() { try? FileManager.default.removeItem(at: url) }
}

/// Written by the user and not at ZipLogger yet. It has its id from the start, so sending it again is not a second message.
package final class Unsent: Codable {
    let id: String
    var conversation: String
    let text: String, email: String?, at: String
    var moved = false
    var state = Message.State.sending
    var tries = 0

    init(id: String, conversation: String, text: String, email: String?, at: String) {
        (self.id, self.conversation, self.text, self.email, self.at) = (id, conversation, text, email, at)
    }

    // After a restart it is tried again from the beginning.
    private enum CodingKeys: String, CodingKey { case id, conversation, text, email, at, moved }
}
