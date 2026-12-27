import Foundation

package struct RGB: Equatable {
    package let red: Int, green: Int, blue: Int
    package init(_ red: Int, _ green: Int, _ blue: Int) { (self.red, self.green, self.blue) = (red, green, blue) }

    /// Only #rrggbb is a colour.
    package init?(hex: String?) {
        guard let hex, hex.utf8.count == 7, hex.first == "#", hex.dropFirst().allSatisfy({ $0.isASCII && $0.isHexDigit }), let v = Int(hex.dropFirst(), radix: 16) else { return nil }
        self.init(v >> 16, v >> 8 & 255, v & 255)
    }

    var light: Double { Double(red) * 0.299 + Double(green) * 0.587 + Double(blue) * 0.114 }
}

/// The workspace's look, with the rules and defaults of look() in the browser SDK's dom.js.
package struct Look: Equatable {
    package let accent: RGB, onAccent: RGB, background: RGB, text: RGB, radius: Double, dark: Bool
    /// The second colour of the header: the accent moved away from its text, so what is written on it stays as readable.
    package let deeper: RGB

    package init(theme: JSON, systemIsDark: Bool) {
        let mode = theme["theme"]?.text ?? "light"
        dark = mode == "dark" || (mode == "auto" && systemIsDark)
        let pick = { (key: String, fallback: RGB) in RGB(hex: theme[key]?.text) ?? fallback }
        accent = pick("accentColor", RGB(0x25, 0x63, 0xEB))
        onAccent = pick("accentTextColor", RGB(255, 255, 255))
        background = pick("background", dark ? RGB(0x1F, 0x29, 0x37) : RGB(255, 255, 255))
        text = pick("textColor", dark ? RGB(0xF3, 0xF4, 0xF6) : RGB(0x1F, 0x29, 0x33))
        radius = min(48, max(0, theme["radius"]?.number ?? 12))
        let to = onAccent.light > accent.light ? 0.0 : 255.0
        let move = { (v: Int) in Int((Double(v) * 0.78 + to * 0.22).rounded()) }
        deeper = RGB(move(accent.red), move(accent.green), move(accent.blue))
    }

    /// Red on what is behind it.
    package var error: RGB { dark ? RGB(0xFC, 0xA5, 0xA5) : RGB(0xB9, 0x1C, 0x1C) }

    /// Whether the system's light or dark mode changes anything.
    package static func followsSystem(_ theme: JSON) -> Bool { theme["theme"]?.text == "auto" }
}
