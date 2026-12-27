import Foundation

/// The conversation as lines to draw, in the order and with the words of thread() in the browser SDK's chat.js.
package struct ThreadRow: Equatable {
    package enum Kind: Equatable {
        case older
        case greeting(String)
        case day(String)
        /// Who wrote the messages under it, and when.
        case by(String, mine: Bool)
        case message(String, mine: Bool, waiting: Bool)
        case failed(id: String)
    }
    /// Another key is another row: a key's content never changes.
    package let key: String
    package let kind: Kind
}

/// The words for days and times, in the app's language.
package struct Words {
    private let dayFormat = DateFormatter(), timeFormat = DateFormatter()
    package init(locale: Locale, timeZone: TimeZone) {
        for f in [dayFormat, timeFormat] { (f.locale, f.timeZone) = (locale, timeZone) }
        dayFormat.setLocalizedDateFormatFromTemplate("EEEMMMd")
        (timeFormat.dateStyle, timeFormat.timeStyle) = (.none, .short)
    }
    package func day(_ date: Date?) -> String { date.map(dayFormat.string) ?? "" }
    package func time(_ date: Date?) -> String { date.map(timeFormat.string) ?? "" }
}

package enum ThreadRows {
    package static func make(messages: [Message], more: Bool, chat: ChatSettings, labels: Labels, words: Words) -> [ThreadRow] {
        var rows: [ThreadRow] = []
        var used: [String: Int] = [:]
        // A list view takes no key twice, and the same day can come again when clocks disagree.
        let add = { (key: String, kind: ThreadRow.Kind) in
            used[key, default: 0] += 1
            let n = used[key] ?? 1
            rows.append(ThreadRow(key: n == 1 ? key : "\(key)#\(n)", kind: kind))
        }
        if more { add("older", .older) } else if let greeting = chat.greeting { add("hi", .greeting(greeting)) }
        var before: Message?
        for m in messages {
            let day = words.day(m.date)
            if m.date != nil, before == nil || words.day(before?.date) != day { add("d\(day)", .day(day)) }
            let who = m.mine ? labels["you"] : m.name ?? chat.teamName ?? labels["team"]
            let pause = m.date.flatMap { now in before?.date.map { now.timeIntervalSince($0) } } ?? 0
            if before == nil || before?.mine != m.mine || before?.name != m.name || pause > 600 {
                add("b\(m.id)", .by([who, words.time(m.date)].filter { !$0.isEmpty }.map { "\u{2068}\($0)\u{2069}" }.joined(separator: " · "), mine: m.mine))
            }
            add("m\(m.id)\(m.state?.rawValue ?? "")", .message(m.text, mine: m.mine, waiting: m.state != nil))
            if m.state == .failed { add("f\(m.id)", .failed(id: m.id)) }
            before = m
        }
        return rows
    }
}

/// The line at the top.
package struct Header: Equatable {
    package let title: String, subtitle: String?, letter: String, back: Bool

    package init(chat: ChatSettings, labels: Labels, listing: Bool, hasList: Bool) {
        title = listing ? labels["conversations"] : chat.title ?? chat.teamName ?? labels["chat"]
        subtitle = listing ? nil : chat.replyTime
        letter = (chat.teamName ?? chat.title ?? labels["chat"]).first.map { String($0).uppercased() } ?? ""
        back = !listing && hasList
    }
}
