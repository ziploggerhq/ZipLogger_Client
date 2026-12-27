import Foundation

/// A conversation as the list shows it.
package struct Conversation: Equatable {
    package let id: String, status: String, unread: Int, lastFrom: String?, preview: String?, lastMessageAt: String?
    package let last: Date

    package init?(_ json: JSON?) {
        guard let json, let id = json["id"]?.text else { return nil }
        self.id = id
        status = json["status"]?.text ?? "open"
        unread = max(0, json["unread"]?.whole ?? 0)
        lastFrom = json["lastFrom"]?.text
        preview = json["preview"]?.text
        lastMessageAt = json["lastMessageAt"]?.text
        last = ChatTime.parse(lastMessageAt) ?? .distantPast
    }

    package var json: JSON {
        var o: [String: JSON] = ["id": .string(id), "status": .string(status), "unread": .int(unread)]
        o.put("lastFrom", lastFrom)
        o.put("preview", preview)
        o.put("lastMessageAt", lastMessageAt)
        return .object(o)
    }
}

package struct Message: Equatable {
    package enum State: String { case sending, failed }

    /// Its place in the conversation; nil while it is not sent.
    package let n: Int?
    package let id: String, mine: Bool, text: String, at: String?, name: String?, state: State?
    package let date: Date?

    package init(n: Int?, id: String, mine: Bool, text: String, at: String?, name: String? = nil, state: State? = nil) {
        (self.n, self.id, self.mine, self.text, self.at, self.name, self.state) = (n, id, mine, text, at, name, state)
        date = ChatTime.parse(at)
    }

    package init?(_ json: JSON?) {
        guard let json, let n = json["n"]?.whole, let id = json["id"]?.text else { return nil }
        self.init(n: n, id: id, mine: json["from"]?.text == "visitor", text: json["text"]?.text ?? "", at: json["at"]?.text, name: json["name"]?.text)
    }

    package var json: JSON {
        var o: [String: JSON] = ["id": .string(id), "from": .string(mine ? "visitor" : "team"), "text": .string(text)]
        if let n { o["n"] = .int(n) }
        o.put("at", at)
        o.put("name", name)
        o.put("state", state?.rawValue)
        return .object(o)
    }
}

/// What the workspace set for its chat (`chat` in the answer of bootstrap).
package struct ChatSettings: Equatable {
    package let json: JSON
    package init(_ json: JSON) { self.json = json }
    package var title: String? { json["title"]?.text }
    package var greeting: String? { json["greeting"]?.text }
    package var replyTime: String? { json["replyTime"]?.text }
    package var teamName: String? { json["teamName"]?.text }
    package var picture: URL? { ChatText.picture(json["avatarUrl"]?.text) }
    package var askEmail: Bool { json["askEmail"]?.flag ?? false }
    /// Which look apps use when they leave it to the workspace. Missing or unknown is native.
    package var wantsWeb: Bool { json["appLook"]?.text == "web" }
}
