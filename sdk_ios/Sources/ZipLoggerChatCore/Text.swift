import Foundation

/// What people write is text. Only http and https addresses in it become links.
package enum ChatText {
    package static let longest = 5_000

    package struct Part: Equatable {
        package let text: String
        package let url: URL?
        package init(_ text: String, _ url: URL? = nil) { (self.text, self.url) = (text, url) }
    }

    private static let address = try? NSRegularExpression(pattern: "https?://[^\\s<>\"]{3,2000}", options: .caseInsensitive)

    package static func linked(_ text: String) -> [Part] {
        let all = text as NSString
        var parts: [Part] = []
        var at = 0
        for m in address?.matches(in: text, range: NSRange(location: 0, length: all.length)) ?? [] {
            // The full stop after an address ends the sentence, and a bracket closes what was opened before it.
            var url = without(".,;:!?'*", all.substring(with: m.range))
            if url.hasSuffix(")"), !url.contains("(") { url = without(").,;:!?", url) }
            guard let link = link(url) else { continue }
            if m.range.location > at { parts.append(Part(all.substring(with: NSRange(location: at, length: m.range.location - at)))) }
            parts.append(Part(url, link))
            at = m.range.location + (url as NSString).length
        }
        if at < all.length { parts.append(Part(all.substring(from: at))) }
        return parts
    }

    private static func without(_ ends: String, _ text: String) -> String {
        var text = Substring(text)
        while let last = text.unicodeScalars.last, ends.unicodeScalars.contains(last) { text = Substring(text.unicodeScalars.dropLast()) }
        return String(text)
    }

    /// An http(s) address that may be opened, or nil. Never one with a name and a password in it, which is there to mislead.
    package static func link(_ text: String) -> URL? { web(text, ["https", "http"]) }
    /// The address of a picture: https only.
    package static func picture(_ text: String?) -> URL? { text.flatMap { web($0, ["https"]) } }

    private static func web(_ text: String, _ schemes: [String]) -> URL? {
        guard !text.isEmpty, text.utf16.count <= 2_048, !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 || $0 == "\\" }) else { return nil }
        // Written with letters of any language, as people copy them. Before iOS 17, URL takes only ASCII.
        let ascii = text.unicodeScalars.map { $0.isASCII && !" \"<>^`{|}".unicodeScalars.contains($0) ? String($0) : String($0).utf8.map { String(format: "%%%02X", $0) }.joined() }.joined()
        guard let parts = URLComponents(string: ascii), let scheme = parts.scheme?.lowercased(), schemes.contains(scheme),
              let host = parts.host, !host.isEmpty, !host.contains("%"), host.unicodeScalars.allSatisfy(\.isASCII), parts.user == nil, parts.password == nil else { return nil }
        return parts.url
    }

    /// Whether the text is written from the right, by its first letter that has a direction; nil when it has none.
    package static func rightToLeft(_ text: String) -> Bool? {
        for c in text.unicodeScalars {
            switch c.value {
            case 0x0590...0x08FF, 0xFB1D...0xFDFF, 0xFE70...0xFEFC, 0x10800...0x10FFF, 0x1E800...0x1EFFF, 0x200F: return true
            case 0x200E: return false
            default: if c.properties.isAlphabetic { return false }
            }
        }
        return nil
    }

    /// A line of the app itself, such as a name and a time, that runs the way the app does. Its parts are kept apart (U+2068), and then no
    /// letter is left to tell the direction: a label takes such a line for one from the left, also in a Hebrew app.
    package static func line(_ text: String, rightToLeft: Bool) -> String { rightToLeft ? "\u{200F}" + text : text }

    /// At most 5,000 characters as ZipLogger counts them (UTF-16), and never half a character.
    package static func cut(_ text: String, to length: Int = longest) -> String {
        guard text.utf16.count > length else { return text }
        var out = ""
        var count = 0
        for c in text {
            count += c.utf16.count
            if count > length { break }
            out.append(c)
        }
        return out
    }

    package static func trimmed(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The rule of a browser's email field.
    package static func isEmail(_ text: String) -> Bool {
        text.utf16.count <= 320 && text.range(of: "^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\\z", options: .regularExpression) != nil
    }

    /// An id as the device and ZipLogger make them: 8 to 64 letters, digits or dashes.
    package static func isId(_ text: String) -> Bool { (8...64).contains(text.utf8.count) && text.utf8.allSatisfy { UInt8(ascii: "a")...UInt8(ascii: "z") ~= $0 || UInt8(ascii: "A")...UInt8(ascii: "Z") ~= $0 || UInt8(ascii: "0")...UInt8(ascii: "9") ~= $0 || $0 == UInt8(ascii: "-") } }

    /// A short name for something that is not to be kept or shown itself. The same as in the browser SDK.
    package static func fingerprint(_ value: String) -> String {
        String(value.unicodeScalars.reduce(UInt32(2_166_136_261)) { ($0 ^ $1.value) &* 16_777_619 }, radix: 36)
    }
}

package enum ChatTime {
    /// An ISO 8601 time with any number of decimals: .NET writes seven, which ISO8601DateFormatter does not read.
    package static func parse(_ text: String?) -> Date? {
        guard let text, let m = pattern?.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) else { return nil }
        let part = { (i: Int) -> String? in m.range(at: i).location == NSNotFound ? nil : (text as NSString).substring(with: m.range(at: i)) }
        let n = { (i: Int) -> Int in part(i).flatMap { Int($0) } ?? 0 }
        var c = DateComponents()
        (c.year, c.month, c.day, c.hour, c.minute, c.second) = (n(1), n(2), n(3), n(4), n(5), n(6))
        guard (1...12).contains(n(2)), (1...31).contains(n(3)), n(4) < 25, n(5) < 60, n(6) < 61, let date = utc.date(from: c) else { return nil }
        let offset = (n(9) * 60 + n(10)) * 60 * (part(8) == "-" ? -1 : 1)
        return date.addingTimeInterval((part(7).flatMap { Double("0" + $0) } ?? 0) - Double(offset))
    }

    private static let pattern = try? NSRegularExpression(pattern: "^(\\d{4})-(\\d\\d)-(\\d\\d)T(\\d\\d):(\\d\\d):(\\d\\d)(\\.\\d+)?(?:Z|([+-])(\\d\\d):(\\d\\d))\\z")
    private static let utc: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(secondsFromGMT: 0) ?? c.timeZone
        return c
    }()

    package static func text(_ date: Date) -> String {
        let c = utc.dateComponents([.year, .month, .day, .hour, .minute, .second, .nanosecond], from: date)
        return String(format: "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ", c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0, c.minute ?? 0, c.second ?? 0, (c.nanosecond ?? 0) / 1_000_000)
    }
}
