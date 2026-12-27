import Foundation

/// A JSON value. What ZipLogger, the app and the page say is read into this and checked field by field, so one odd field costs that
/// field and not the whole answer.
package enum JSON: Equatable, Codable {
    case null, bool(Bool), int(Int), double(Double), string(String), array([JSON]), object([String: JSON])

    package init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Int.self) { self = .int(v) }
        else if let v = try? c.decode(Double.self) { self = .double(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSON].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSON].self)) }
    }

    package func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .double(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    package static func parse(_ data: Data) -> JSON? { try? JSONDecoder().decode(JSON.self, from: data) }

    /// Attributes as an app has them. A date becomes text; what cannot be JSON is left out.
    package init(app values: [String: Any]) {
        var out: [String: JSON] = [:]
        for (key, value) in values {
            let value = (value as? Date).map { ISO8601DateFormatter().string(from: $0) as Any } ?? value
            guard JSONSerialization.isValidJSONObject([key: value]), let data = try? JSONSerialization.data(withJSONObject: [key: value]),
                  case .object(let one)? = JSON.parse(data) else { continue }
            out[key] = one[key]
        }
        self = .object(out)
    }

    package subscript(key: String) -> JSON? { if case .object(let o) = self { return o[key] }; return nil }
    /// Text, or nil when it is empty or something else.
    package var text: String? { if case .string(let s) = self, !s.isEmpty { return s }; return nil }
    package var flag: Bool { self == .bool(true) }
    package var items: [JSON] { if case .array(let a) = self { return a }; return [] }
    package var number: Double? {
        switch self {
        case .int(let v): return Double(v)
        case .double(let v): return v
        default: return nil
        }
    }
    package var whole: Int? {
        switch self {
        case .int(let v): return v
        case .double(let v): return Int(exactly: v)
        default: return nil
        }
    }

    /// As text that is JSON and can also stand inside a script or an HTML page as it is: `<` and the two line ends JavaScript knows and
    /// JSON does not are escaped. Keys are sorted, so equal values are equal texts.
    package var source: String {
        var out = ""
        write(to: &out)
        return out
    }

    private func write(to out: inout String) {
        switch self {
        case .null: out += "null"
        case .bool(let v): out += v ? "true" : "false"
        case .int(let v): out += String(v)
        case .double(let v): out += !v.isFinite ? "null" : Int(exactly: v).map(String.init) ?? "\(v)"
        case .string(let v): JSON.quote(v, to: &out)
        case .array(let v):
            out += "["
            for (i, item) in v.enumerated() { if i > 0 { out += "," }; item.write(to: &out) }
            out += "]"
        case .object(let v):
            out += "{"
            for (i, key) in v.keys.sorted().enumerated() {
                if i > 0 { out += "," }
                JSON.quote(key, to: &out)
                out += ":"
                v[key]?.write(to: &out)
            }
            out += "}"
        }
    }

    private static func quote(_ text: String, to out: inout String) {
        out += "\""
        for c in text.unicodeScalars {
            switch c {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "<", "\u{2028}", "\u{2029}", "\u{00}"..."\u{1F}", "\u{7F}":
                let hex = String(c.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default: out.unicodeScalars.append(c)
            }
        }
        out += "\""
    }
}

package extension Dictionary where Key == String, Value == JSON {
    /// Sets the text, or nothing when there is none: a missing field, not a null.
    mutating func put(_ key: String, _ value: String?) { if let value { self[key] = .string(value) } }
}
