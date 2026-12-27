import Foundation

/// What is said between the app and the page of the "web" look. The page knows no key, no secret and no address; what it says is not
/// trusted: only known messages, of a sensible length, about things that are there.
package enum PageMessage: Equatable {
    case ready, open(String), begin, send(String, email: String?), again(String), older, draft(String), seeing(String?), link(URL), close

    /// nil: not a message this app knows.
    package init?(_ text: String) {
        guard text.utf16.count <= 64_000, let m = JSON.parse(Data(text.utf8)), let type = m["type"]?.text else { return nil }
        let id = m["id"]?.text.flatMap { ChatText.isId($0) ? $0 : nil }
        switch type {
        case "ready": self = .ready
        case "begin": self = .begin
        case "older": self = .older
        case "close": self = .close
        case "open": guard let id else { return nil }; self = .open(id)
        case "again": guard let id else { return nil }; self = .again(id)
        case "seeing":
            // null: a conversation that was not started yet. false: the list.
            if let id { self = .seeing(id) } else if m["id"] == .null || m["id"] == .bool(false) { self = .seeing(nil) } else { return nil }
        case "send":
            guard let words = m["text"]?.text, words.utf16.count <= ChatText.longest, !ChatText.trimmed(words).isEmpty else { return nil }
            let email = m["email"]?.text
            guard email.map(ChatText.isEmail) ?? true else { return nil }
            self = .send(words, email: email)
        case "draft":
            guard case .string(let words)? = m["text"], words.utf16.count <= ChatText.longest else { return nil }
            self = .draft(words)
        case "link": guard let url = m["url"]?.text.flatMap(ChatText.link) else { return nil }; self = .link(url)
        default: return nil
        }
    }
}

/// Does what the page says, and has the state for it.
@MainActor package final class PageBridge {
    private let engine: Engine
    private var sent: String?
    private var ready = false
    private let run: (String) -> Void, open: (URL) -> Void, close: () -> Void

    /// `run` runs a script in the page, `open` opens an address outside the app.
    package init(engine: Engine, run: @escaping (String) -> Void, open: @escaping (URL) -> Void, close: @escaping () -> Void) {
        (self.engine, self.run, self.open, self.close) = (engine, run, open, close)
    }

    /// The page is gone and is being loaded again.
    package func reloading() { (ready, sent) = (false, nil) }

    /// The page is told everything again with the next update. What it measures itself, the text size, is different.
    package func forget() { sent = nil }

    package func received(_ text: String, rightToLeft: Bool, language: String?) {
        guard let message = PageMessage(text) else { return }
        let talk = engine.talk
        switch message {
        case .ready: (ready, sent) = (true, nil)
        case .open(let id): if talk?.rows.contains(where: { $0.id == id }) == true { talk?.open(id) }
        case .begin: talk?.begin()
        case .send(let words, let email): engine.send(words, email: email)
        case .again(let id): talk?.again(id)
        case .older: talk?.older()
        case .draft(let words): talk?.write(words)
        case .seeing(let id): engine.see(id)
        case .link(let url): open(url)
        case .close: close()
        }
        update(rightToLeft: rightToLeft, language: language)
    }

    /// Tells the page all there is, when something of it changed.
    package func update(rightToLeft: Bool, language: String?) {
        guard ready, let talk = engine.talk, let chat = engine.chat else { return }
        let state = JSON.object([
            "theme": engine.theme, "chat": chat.json, "labels": engine.labels.json, "dir": .string(rightToLeft ? "rtl" : "ltr"), "language": language.map(JSON.string) ?? .null,
            "current": talk.at.map(JSON.string) ?? .null, "list": .array(talk.rows.map(\.json)), "messages": .array(talk.messages.map(\.json)), "more": .bool(talk.more),
            "wantsEmail": .bool(engine.wantsEmail), "draftVersion": .int(engine.draftVersion),
        ])
        // The draft goes with every state and is no reason for one: the page is where it is written.
        guard state.source != sent, case .object(var all) = state else { return }
        sent = state.source
        all["draft"] = .string(talk.draft)
        run("ZipLoggerChatView.state(\(JSON.object(all).source))")
    }
}
