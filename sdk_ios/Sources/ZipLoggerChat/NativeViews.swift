#if canImport(UIKit)
import UIKit
import ZipLoggerChatCore

// The parts of the native look. Sizes are at least 44 points where something can be pressed, texts follow the size chosen in iOS,
// and everything is placed by leading and trailing, so it turns around in a right-to-left app.

@MainActor private func label(_ style: UIFont.TextStyle, lines: Int = 0) -> UILabel {
    let l = UILabel()
    l.font = .preferredFont(forTextStyle: style)
    l.adjustsFontForContentSizeCategory = true
    l.numberOfLines = lines
    l.translatesAutoresizingMaskIntoConstraints = false
    return l
}

/// Gives way when a stack view hides what it is in.
@MainActor func soft(_ c: NSLayoutConstraint) -> NSLayoutConstraint {
    c.priority = UILayoutPriority(999)
    return c
}

/// As high as its title needs, also on more than one line. A plain UIButton counts one.
@MainActor final class TallButton: UIButton {
    private var tall: CGFloat = 48

    override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: tall) }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.width > 0, let titleLabel else { return }
        let next = max(48, titleLabel.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height.rounded(.up) + 24)
        guard next != tall else { return }
        tall = next
        invalidateIntrinsicContentSize()
    }
}

/// Picture or letter, title, reply time, back and close, on the accent colour.
@MainActor final class HeaderView: UIView {
    let back = UIButton(type: .system)
    let close = UIButton(type: .system)
    let title = label(.headline, lines: 1)
    private let subtitle = label(.footnote, lines: 2)
    private let face = UIView()
    private let letter = label(.headline, lines: 1)
    private let photo = UIImageView()
    private var wanted: URL?

    override class var layerClass: AnyClass { CAGradientLayer.self }

    override init(frame: CGRect) {
        super.init(frame: frame)
        back.setImage(UIImage(systemName: "chevron.backward"), for: .normal)
        back.accessibilityIdentifier = "zl-back"
        close.setImage(UIImage(systemName: "xmark"), for: .normal)
        close.accessibilityIdentifier = "zl-close"
        // Grow with the texts beside them, also while the chat is open.
        for b in [back, close] { b.setPreferredSymbolConfiguration(UIImage.SymbolConfiguration(textStyle: .body), forImageIn: .normal) }
        title.accessibilityTraits = .header
        title.accessibilityIdentifier = "zl-title"
        letter.adjustsFontForContentSizeCategory = false          // the circle does not grow
        letter.font = .systemFont(ofSize: 17, weight: .bold)
        letter.textAlignment = .center
        photo.contentMode = .scaleAspectFill
        photo.translatesAutoresizingMaskIntoConstraints = false
        face.isAccessibilityElement = false
        face.accessibilityElementsHidden = true
        face.layer.cornerRadius = 20
        face.clipsToBounds = true
        face.addSubview(letter)
        face.addSubview(photo)

        let texts = UIStackView(arrangedSubviews: [title, subtitle])
        texts.axis = .vertical
        texts.spacing = 1
        let row = UIStackView(arrangedSubviews: [back, face, texts, close])
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        addSubview(row)
        for v in [title, subtitle] { v.setContentHuggingPriority(.defaultLow, for: .horizontal); v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal) }
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor, constant: 10),
            row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10),
            row.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 12),
            row.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -6),
            soft(back.widthAnchor.constraint(equalToConstant: 44)), back.heightAnchor.constraint(equalToConstant: 44),
            close.widthAnchor.constraint(equalToConstant: 44), close.heightAnchor.constraint(equalToConstant: 44),
            face.widthAnchor.constraint(equalToConstant: 40), face.heightAnchor.constraint(equalToConstant: 40),
            letter.centerXAnchor.constraint(equalTo: face.centerXAnchor), letter.centerYAnchor.constraint(equalTo: face.centerYAnchor),
            photo.topAnchor.constraint(equalTo: face.topAnchor), photo.bottomAnchor.constraint(equalTo: face.bottomAnchor),
            photo.leadingAnchor.constraint(equalTo: face.leadingAnchor), photo.trailingAnchor.constraint(equalTo: face.trailingAnchor),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ h: Header) {
        title.text = h.title
        subtitle.text = h.subtitle
        subtitle.isHidden = h.subtitle == nil
        letter.text = h.letter
        back.isHidden = !h.back
    }

    func paint(_ look: Look) {
        let on = UIColor(look.onAccent)
        backgroundColor = UIColor(look.accent)
        if let g = layer as? CAGradientLayer {
            g.colors = [UIColor(look.accent).cgColor, UIColor(look.deeper).cgColor]
            g.startPoint = CGPoint(x: 0, y: 0)
            g.endPoint = CGPoint(x: 1, y: 1)
        }
        for v in [title, subtitle, letter] { v.textColor = on }
        for b in [back, close] { b.tintColor = on }
        face.backgroundColor = UIColor(look.onAccent, alpha: 0.22)
    }

    /// The letter stays when there is no picture, or it does not come.
    func load(_ url: URL?, _ service: Service) {
        wanted = url
        photo.image = nil
        guard let url else { return }
        service.picture(url) { [weak self] data in
            guard let self, self.wanted == url, let image = data.flatMap({ UIImage(data: $0) }) else { return }
            self.photo.image = image
        }
    }
}

/// One that says where its letters are, which since iOS 16 has to be asked for.
@MainActor private func plainTextView() -> UITextView {
    if #available(iOS 16, *) { return UITextView(usingTextLayoutManager: false) }
    return UITextView()
}

@MainActor final class BubbleCell: UITableViewCell, UITextViewDelegate {
    static let mine = "mine", team = "team"
    private let bubble = UIView()
    private let words = plainTextView()
    private var followed: TimeInterval = -1

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        // Text that can be selected and copied, with links in it that VoiceOver finds.
        words.isEditable = false
        words.isScrollEnabled = false
        words.backgroundColor = .clear
        words.textContainerInset = .zero
        words.textContainer.lineFragmentPadding = 0
        words.dataDetectorTypes = []
        words.delegate = self
        words.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        bubble.layer.cornerCurve = .continuous
        for v in [bubble, words] { v.translatesAutoresizingMaskIntoConstraints = false }
        contentView.addSubview(bubble)
        bubble.addSubview(words)
        let side = reuseIdentifier == Self.mine
            ? bubble.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -16)
            : bubble.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16)
        NSLayoutConstraint.activate([
            side,
            bubble.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            bubble.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),
            bubble.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, multiplier: 0.84),
            bubble.widthAnchor.constraint(lessThanOrEqualToConstant: 640),
            words.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 9),
            words.bottomAnchor.constraint(equalTo: bubble.bottomAnchor, constant: -9),
            words.leadingAnchor.constraint(equalTo: bubble.leadingAnchor, constant: 13),
            words.trailingAnchor.constraint(equalTo: bubble.trailingAnchor, constant: -13),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ text: String, _ look: Look, waiting: Bool) {
        let mine = reuseIdentifier == Self.mine
        let color = UIColor(mine ? look.onAccent : look.text)
        let paragraph = NSMutableParagraphStyle()
        // By its own first letter, whatever the direction of the app.
        switch ChatText.rightToLeft(text) {
        case true?: (paragraph.baseWritingDirection, paragraph.alignment) = (.rightToLeft, .right)
        case false?: (paragraph.baseWritingDirection, paragraph.alignment) = (.leftToRight, .left)
        case nil: break
        }
        let plain: [NSAttributedString.Key: Any] = [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: color, .paragraphStyle: paragraph]
        let all = NSMutableAttributedString(string: "")
        for part in ChatText.linked(text) {
            var attributes = plain
            if let url = part.url { attributes[.link] = url }
            all.append(NSAttributedString(string: part.text, attributes: attributes))
        }
        words.linkTextAttributes = [.foregroundColor: color, .underlineStyle: NSUnderlineStyle.single.rawValue]
        words.attributedText = all
        words.tintColor = color
        bubble.backgroundColor = mine ? UIColor(look.accent) : UIColor(RGB(127, 127, 127), alpha: 0.15)
        bubble.layer.cornerRadius = min(18, look.radius * 1.4)
        bubble.alpha = waiting ? 0.6 : 1
    }

    // Pressed: opened outside. Held: nothing, because the preview would load the page inside the app.
    func textView(_ textView: UITextView, shouldInteractWith URL: URL, in characterRange: NSRange, interaction: UITextItemInteraction) -> Bool {
        if interaction == .invokeDefaultAction { follow(URL) }
        return false
    }

    /// A tap somewhere in this row: on a link it opens it.
    func tapped(_ tap: UITapGestureRecognizer) {
        let point = tap.location(in: words), layout = words.layoutManager
        var url: URL?
        words.textStorage.enumerateAttribute(.link, in: NSRange(location: 0, length: words.textStorage.length)) { value, range, stop in
            guard let link = value as? URL else { return }
            layout.enumerateEnclosingRects(forGlyphRange: layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil), withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: words.textContainer) { rect, end in
                if rect.insetBy(dx: -4, dy: -6).contains(point) { url = link; end.pointee = true }
            }
            if url != nil { stop.pointee = true }
        }
        if let url { follow(url) }
    }

    /// One tap can come both ways.
    private func follow(_ url: URL) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - followed > 1 else { return }
        followed = now
        openOutside(url)
    }
}

/// A day, or who wrote and when.
@MainActor final class LineCell: UITableViewCell {
    static let name = "line"
    private let words = label(.caption1)
    private lazy var centered = words.centerXAnchor.constraint(equalTo: contentView.centerXAnchor)
    private lazy var leading = words.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 18)
    private lazy var trailing = words.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18)
    enum Side { case center, leading, trailing }

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        contentView.addSubview(words)
        NSLayoutConstraint.activate([
            words.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 10),
            words.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),
            words.widthAnchor.constraint(lessThanOrEqualTo: contentView.widthAnchor, constant: -36),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ text: String, _ side: Side, _ look: Look) {
        words.text = text
        words.textColor = UIColor(look.text, alpha: 0.7)
        words.textAlignment = side == .center ? .center : .natural
        NSLayoutConstraint.deactivate([centered, leading, trailing])
        switch side {
        case .center: centered.isActive = true
        case .leading: leading.isActive = true
        case .trailing: trailing.isActive = true
        }
    }
}

/// "Not sent. Try again" under a message.
@MainActor final class FailedCell: UITableViewCell {
    static let name = "failed"
    private let words = label(.footnote)
    private let button = UIButton(type: .system)
    private var again: () -> Void = {}

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        button.titleLabel?.font = .preferredFont(forTextStyle: .footnote)
        button.titleLabel?.adjustsFontForContentSizeCategory = true
        button.accessibilityIdentifier = "zl-again"
        button.addAction(UIAction { [weak self] _ in self?.again() }, for: .touchUpInside)
        let row = UIStackView(arrangedSubviews: [words, button])
        row.alignment = .center
        row.spacing = 8
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: contentView.topAnchor),
            row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -18),
            row.leadingAnchor.constraint(greaterThanOrEqualTo: contentView.leadingAnchor, constant: 18),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ labels: Labels, _ look: Look, again: @escaping () -> Void) {
        self.again = again
        words.text = labels["notSent"]
        words.textColor = UIColor(look.error)
        underline(button, labels["retry"], UIColor(look.text), .footnote)
    }
}

@MainActor private func underline(_ button: UIButton, _ text: String, _ color: UIColor, _ style: UIFont.TextStyle) {
    button.setAttributedTitle(NSAttributedString(string: text, attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: color, .font: UIFont.preferredFont(forTextStyle: style)]), for: .normal)
}

@MainActor final class OlderCell: UITableViewCell {
    static let name = "older"
    private let button = UIButton(type: .system)
    private var press: () -> Void = {}

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        button.accessibilityIdentifier = "zl-older"
        button.translatesAutoresizingMaskIntoConstraints = false
        button.addAction(UIAction { [weak self] _ in
            self?.button.isEnabled = false
            self?.press()
        }, for: .touchUpInside)
        contentView.addSubview(button)
        NSLayoutConstraint.activate([
            button.topAnchor.constraint(equalTo: contentView.topAnchor), button.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            button.centerXAnchor.constraint(equalTo: contentView.centerXAnchor),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ text: String, _ look: Look, busy: Bool, press: @escaping () -> Void) {
        self.press = press
        button.isEnabled = !busy
        underline(button, text, UIColor(look.text), .subheadline)
    }

    func free() { button.isEnabled = true }
}

@MainActor final class ConversationCell: UITableViewCell {
    static let name = "conversation"
    private let preview = label(.body, lines: 1)
    private let day = label(.footnote, lines: 1)
    private let dot = UIView()

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        backgroundColor = .clear
        dot.layer.cornerRadius = 4.5
        let row = UIStackView(arrangedSubviews: [preview, dot, day])
        row.alignment = .center
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(row)
        preview.setContentHuggingPriority(.defaultLow, for: .horizontal)
        preview.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        day.setContentCompressionResistancePriority(.required, for: .horizontal)
        NSLayoutConstraint.activate([
            row.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 14),
            row.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -14),
            row.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 16),
            row.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -16),
            soft(dot.widthAnchor.constraint(equalToConstant: 9)), dot.heightAnchor.constraint(equalToConstant: 9),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .button
        accessibilityIdentifier = "zl-conversation"
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    func show(_ c: Conversation, _ labels: Labels, _ words: Words, _ look: Look) {
        let text = c.preview ?? labels["conversation"], when = words.day(c.lastMessageAt == nil ? nil : c.last), new = c.unread > 0
        preview.text = text
        let body = UIFont.preferredFont(forTextStyle: .body)
        preview.font = new ? body.fontDescriptor.withSymbolicTraits(.traitBold).map { UIFont(descriptor: $0, size: 0) } ?? body : body
        preview.textColor = UIColor(look.text)
        day.text = when
        day.textColor = UIColor(look.text, alpha: 0.7)
        dot.backgroundColor = UIColor(look.accent)
        dot.isHidden = !new
        let marked = UIView()
        marked.backgroundColor = UIColor(look.text, alpha: 0.07)
        selectedBackgroundView = marked
        accessibilityLabel = [text, new ? labels["unread"] : "", when].filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// The box to write in, the send button, and the email field for whoever the app has not named.
@MainActor final class Composer: UIView, UITextViewDelegate {
    var written: (String) -> Void = { _ in }
    var send: () -> Void = {}

    private static let tallest: CGFloat = 140
    private let labels: Labels
    private let line = UIView()
    private let field = UITextView()
    private let hint = label(.body, lines: 1)
    private let button = UIButton(type: .system)
    private let emailLabel = label(.footnote)
    private let emailField = UITextField()
    private let mail = UIStackView()
    private let problem = label(.footnote)
    private lazy var height = field.heightAnchor.constraint(equalToConstant: 44)
    private var width: CGFloat = 0

    init(labels: Labels) {
        self.labels = labels
        super.init(frame: .zero)
        line.translatesAutoresizingMaskIntoConstraints = false
        addSubview(line)

        field.textContainerInset = UIEdgeInsets(top: 11, left: 10, bottom: 11, right: 10)
        field.isScrollEnabled = false
        field.layer.borderWidth = 1
        field.layer.cornerCurve = .continuous
        field.delegate = self
        field.accessibilityLabel = labels["writeMessage"]
        field.accessibilityIdentifier = "zl-field"
        hint.text = labels["writeMessage"]
        hint.isAccessibilityElement = false
        hint.isUserInteractionEnabled = false

        button.setImage(UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .bold)), for: .normal)
        button.layer.cornerRadius = 22
        button.accessibilityLabel = labels["send"]
        button.accessibilityIdentifier = "zl-send"
        button.addAction(UIAction { [weak self] _ in self?.send() }, for: .touchUpInside)

        emailLabel.text = labels["chatEmail"]
        emailField.font = .preferredFont(forTextStyle: .body)
        emailField.adjustsFontForContentSizeCategory = true
        emailField.borderStyle = .roundedRect
        emailField.keyboardType = .emailAddress
        emailField.textContentType = .emailAddress
        emailField.autocapitalizationType = .none
        emailField.autocorrectionType = .no
        emailField.accessibilityLabel = labels["chatEmail"]
        emailField.accessibilityIdentifier = "zl-email"
        mail.axis = .vertical
        mail.spacing = 4
        mail.addArrangedSubview(emailLabel)
        mail.addArrangedSubview(emailField)
        problem.isHidden = true
        problem.accessibilityIdentifier = "zl-problem"

        let row = UIStackView(arrangedSubviews: [field, button])
        row.alignment = .bottom
        row.spacing = 8
        let all = UIStackView(arrangedSubviews: [mail, problem, row])
        all.axis = .vertical
        all.spacing = 8
        all.translatesAutoresizingMaskIntoConstraints = false
        addSubview(all)
        // Beside the field and not in it: inside a text view, "leading" is another place in a right-to-left app.
        addSubview(hint)
        NSLayoutConstraint.activate([
            line.topAnchor.constraint(equalTo: topAnchor), line.leadingAnchor.constraint(equalTo: leadingAnchor), line.trailingAnchor.constraint(equalTo: trailingAnchor),
            line.heightAnchor.constraint(equalToConstant: 1),
            all.topAnchor.constraint(equalTo: topAnchor, constant: 10), soft(all.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10)),
            all.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12), all.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
            soft(emailField.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)),
            button.widthAnchor.constraint(equalToConstant: 44), button.heightAnchor.constraint(equalToConstant: 44),
            height,
            hint.topAnchor.constraint(equalTo: field.topAnchor, constant: 11),
            hint.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 15),
            hint.widthAnchor.constraint(lessThanOrEqualTo: field.widthAnchor, constant: -30),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    var text: String {
        get { field.text ?? "" }
        set { if field.text != newValue { field.text = newValue }; grow() }
    }
    var email: String { emailField.text ?? "" }
    var asksEmail: Bool {
        get { !mail.isHidden }
        set { if mail.isHidden == newValue { mail.isHidden = !newValue } }
    }

    func focus() { field.becomeFirstResponder() }

    func refuseEmail() {
        problem.text = labels["invalid"]
        problem.isHidden = false
        emailField.becomeFirstResponder()
        UIAccessibility.post(notification: .announcement, argument: labels["invalid"])
    }

    func accepted() { problem.isHidden = true }

    func paint(_ look: Look) {
        let text = UIColor(look.text), back = UIColor(look.background)
        backgroundColor = back
        line.backgroundColor = UIColor(look.text, alpha: 0.18)
        field.backgroundColor = back
        field.textColor = text
        field.tintColor = UIColor(look.accent)
        field.layer.borderColor = UIColor(look.text, alpha: 0.18).cgColor
        field.layer.cornerRadius = min(20, look.radius * 1.5)
        hint.textColor = UIColor(look.text, alpha: 0.6)
        button.backgroundColor = UIColor(look.accent)
        button.tintColor = UIColor(look.onAccent)
        emailLabel.textColor = text
        emailField.textColor = text
        emailField.backgroundColor = back
        problem.textColor = UIColor(look.error)
        // The text size may be another one. The field does not follow it by itself: that would be after its height was measured.
        field.font = .preferredFont(forTextStyle: .body)
        hint.font = .preferredFont(forTextStyle: .body)
        width = 0
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard field.bounds.width != width else { return }
        width = field.bounds.width
        grow()
    }

    private func grow() {
        hint.isHidden = !field.text.isEmpty
        guard field.bounds.width > 0 else { return }
        let wanted = max(field.sizeThatFits(CGSize(width: field.bounds.width, height: .greatestFiniteMagnitude)).height, needed).rounded(.up)
        field.isScrollEnabled = wanted > Self.tallest
        let next = min(Self.tallest, max(44, wanted))
        if height.constant != next { height.constant = next }
    }

    /// What the words need in the font of now: an empty text view goes on measuring with the one it had.
    private var needed: CGFloat {
        let font = UIFont.preferredFont(forTextStyle: .body), words = field.text ?? ""
        let around = field.textContainerInset, side = field.textContainer.lineFragmentPadding
        let room = CGSize(width: field.bounds.width - around.left - around.right - 2 * side, height: .greatestFiniteMagnitude)
        // An empty last line counts.
        let all = NSAttributedString(string: words.isEmpty || words.hasSuffix("\n") ? words + " " : words, attributes: [.font: font])
        return all.boundingRect(with: room, options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).height + around.top + around.bottom
    }

    func textViewDidChange(_ textView: UITextView) {
        // Not in the middle of a word of Japanese, Chinese or Korean input.
        if textView.markedTextRange == nil {
            let cut = ChatText.cut(textView.text)
            if cut != textView.text { textView.text = cut }
        }
        grow()
        written(ChatText.cut(textView.text))
    }
}
#endif
