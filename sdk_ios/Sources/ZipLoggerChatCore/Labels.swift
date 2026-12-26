/// The texts of the chat. Keys and English are those of the browser SDK (ENGAGE_LABELS in engage.js).
package struct Labels: Equatable {
    package static let english = [
        "close": "Close", "send": "Send", "back": "Back", "invalid": "Please check this answer.", "retry": "Try again", "unread": "New",
        "chat": "Chat", "conversation": "Conversation", "conversations": "Conversations", "newConversation": "New conversation",
        "writeMessage": "Write a message…", "you": "You", "team": "Support", "older": "Earlier messages", "notSent": "Not sent.",
        "chatEmail": "Your email, in case you leave before we answer (optional)",
    ]

    package let all: [String: String]
    package init(_ own: [String: String] = [:]) { all = Labels.english.merging(own) { _, new in new } }
    package subscript(_ key: String) -> String { all[key] ?? key }
    package var json: JSON { .object(all.mapValues { .string($0) }) }
}
