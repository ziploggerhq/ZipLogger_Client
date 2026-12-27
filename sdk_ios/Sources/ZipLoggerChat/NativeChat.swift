#if canImport(UIKit)
import UIKit
import ZipLoggerChatCore

/// The "native" look: UIKit's own controls. What is in it, and in which order, is decided by the core (ThreadRows, Header).
@MainActor final class NativeChat: UIViewController, ChatScreen, UITableViewDelegate, UIGestureRecognizerDelegate {
    private let engine: Engine
    private let close: () -> Void
    private var look: Look
    private let words = Words(locale: .current, timeZone: .current)

    private let header = HeaderView()
    private let thread = UITableView(frame: .zero, style: .plain)
    private let list = UITableView(frame: .zero, style: .plain)
    private let composer: Composer
    private let startBar = UIView()
    private let startButton = TallButton(type: .system)
    private lazy var threadData = UITableViewDiffableDataSource<Int, String>(tableView: thread) { [weak self] table, path, key in self?.threadCell(table, path, key) }
    private lazy var listData = UITableViewDiffableDataSource<Int, String>(tableView: list) { [weak self] table, path, key in self?.listCell(table, path, key) }

    private var listing: Bool
    private var rows: [String: ThreadRow] = [:]
    private var keys: [String] = []
    private var conversations: [String: Conversation] = [:]
    private var shown: String?              // which conversation the rows are of
    private var firstMessage: String?       // the oldest one that is drawn
    private var atEnd = true
    private var threadHeight: CGFloat = 0
    private var draftVersion = -1
    private var loadingOlder = false
    private var picture: URL?

    init(engine: Engine, close: @escaping () -> Void) {
        (self.engine, self.close) = (engine, close)
        look = Look(theme: engine.theme, systemIsDark: false)
        composer = Composer(labels: engine.labels)
        listing = engine.talk?.at == nil && engine.talk?.rows.isEmpty == false
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { return nil }

    // ---- made once ------------------------------------------------------------------------------------------------------

    override func viewDidLoad() {
        super.viewDidLoad()
        header.back.accessibilityLabel = engine.labels["conversations"]
        header.back.addAction(UIAction { [weak self] _ in self?.showList() }, for: .touchUpInside)
        header.close.accessibilityLabel = engine.labels["close"]
        header.close.addAction(UIAction { [weak self] _ in self?.close() }, for: .touchUpInside)

        for table in [thread, list] {
            table.delegate = self
            table.rowHeight = UITableView.automaticDimension
            table.estimatedRowHeight = 56
            table.contentInsetAdjustmentBehavior = .never
            table.backgroundColor = .clear
            table.sectionHeaderTopPadding = 0
        }
        thread.separatorStyle = .none
        thread.allowsSelection = false
        thread.keyboardDismissMode = .interactive
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.cancelsTouchesInView = false
        tap.delegate = self
        thread.addGestureRecognizer(tap)
        thread.contentInset = UIEdgeInsets(top: 12, left: 0, bottom: 12, right: 0)
        thread.accessibilityIdentifier = "zl-thread"
        thread.register(BubbleCell.self, forCellReuseIdentifier: BubbleCell.mine)
        thread.register(BubbleCell.self, forCellReuseIdentifier: BubbleCell.team)
        thread.register(LineCell.self, forCellReuseIdentifier: LineCell.name)
        thread.register(FailedCell.self, forCellReuseIdentifier: FailedCell.name)
        thread.register(OlderCell.self, forCellReuseIdentifier: OlderCell.name)
        list.register(ConversationCell.self, forCellReuseIdentifier: ConversationCell.name)
        list.accessibilityIdentifier = "zl-list"
        list.tableFooterView = UIView(frame: .zero)

        startButton.setTitle(engine.labels["newConversation"], for: .normal)
        startButton.titleLabel?.numberOfLines = 0
        startButton.titleLabel?.textAlignment = .center
        startButton.accessibilityIdentifier = "zl-new"
        startButton.addAction(UIAction { [weak self] _ in self?.begin() }, for: .touchUpInside)
        startBar.addSubview(startButton)

        composer.written = { [weak self] in self?.engine.talk?.write($0) }
        composer.send = { [weak self] in self?.send() }

        let bottom = UIStackView(arrangedSubviews: [composer, startBar])
        bottom.axis = .vertical
        for v in [header, thread, list, bottom] {
            v.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(v)
        }
        startButton.translatesAutoresizingMaskIntoConstraints = false
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: view.topAnchor),
            header.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            header.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            thread.topAnchor.constraint(equalTo: header.bottomAnchor),
            thread.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            thread.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            thread.bottomAnchor.constraint(equalTo: bottom.topAnchor),
            list.topAnchor.constraint(equalTo: thread.topAnchor),
            list.leadingAnchor.constraint(equalTo: thread.leadingAnchor),
            list.trailingAnchor.constraint(equalTo: thread.trailingAnchor),
            list.bottomAnchor.constraint(equalTo: thread.bottomAnchor),
            bottom.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            bottom.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            // The top of the keyboard, or the safe area's end while there is none.
            bottom.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            startButton.topAnchor.constraint(equalTo: startBar.topAnchor, constant: 12),
            soft(startButton.bottomAnchor.constraint(equalTo: startBar.bottomAnchor, constant: -12)),
            startButton.leadingAnchor.constraint(equalTo: startBar.leadingAnchor, constant: 16),
            startButton.trailingAnchor.constraint(equalTo: startBar.trailingAnchor, constant: -16),
            startButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 48),
        ])
        paint()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        guard thread.bounds.height != threadHeight else { return }
        // The keyboard came or went: the last message stays above the box.
        threadHeight = thread.bounds.height
        if atEnd { toEnd() }
    }

    // ---- drawn again ------------------------------------------------------------------------------------------------------

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        if isViewLoaded, traitCollection.looksOther(than: previous) { restyle() }
    }

    private func restyle() {
        paint()
        for data in [threadData, listData] {
            var all = data.snapshot()
            all.reloadSections(all.sectionIdentifiers)
            data.apply(all, animatingDifferences: false)
        }
        if atEnd { toEnd() }
    }

    private func paint() {
        look = Look(theme: engine.theme, systemIsDark: traitCollection.userInterfaceStyle == .dark)
        view.backgroundColor = UIColor(look.background)
        view.tintColor = UIColor(look.accent)
        header.paint(look)
        composer.paint(look)
        list.separatorColor = UIColor(look.text, alpha: 0.18)
        startButton.backgroundColor = UIColor(look.accent)
        startButton.setTitleColor(UIColor(look.onAccent), for: .normal)
        startButton.layer.cornerRadius = min(24, look.radius * 0.6)
        startButton.titleLabel?.font = .preferredFont(forTextStyle: .headline)          // the text size may be another one
        startButton.setNeedsLayout()
    }

    func refresh() {
        guard isViewLoaded, let talk = engine.talk, let chat = engine.chat else { return }
        let now = Look(theme: engine.theme, systemIsDark: traitCollection.userInterfaceStyle == .dark)
        if now != look { restyle() }
        if talk.rows.isEmpty { listing = false }
        header.show(Header(chat: chat, labels: engine.labels, listing: listing, hasList: !talk.rows.isEmpty))
        if picture != chat.picture {
            picture = chat.picture
            header.load(chat.picture, engine.service)
        }
        thread.isHidden = listing
        list.isHidden = !listing
        composer.isHidden = listing
        startBar.isHidden = !listing
        composer.asksEmail = engine.wantsEmail
        if engine.draftVersion != draftVersion {
            draftVersion = engine.draftVersion
            composer.text = talk.draft
        }
        if listing { drawList(talk) } else { drawThread(talk, chat) }
        engine.see(listing ? nil : talk.at)
    }

    private func drawList(_ talk: Conversations) {
        var next: [String] = []
        for c in talk.rows {
            let key = "\(c.id) \(c.unread > 0) \(c.lastMessageAt ?? "") \(c.preview ?? "")"
            if conversations[key] == nil { conversations[key] = c }
            next.append(key)
        }
        conversations = conversations.filter { next.contains($0.key) }
        guard listData.snapshot().itemIdentifiers != next else { return }
        var all = NSDiffableDataSourceSnapshot<Int, String>()
        all.appendSections([0])
        all.appendItems(next, toSection: 0)
        listData.apply(all, animatingDifferences: false)
    }

    private func drawThread(_ talk: Conversations, _ chat: ChatSettings) {
        let messages = talk.messages
        let made = ThreadRows.make(messages: messages, more: talk.more, chat: chat, labels: engine.labels, words: words)
        let next = made.map(\.key)
        let other = shown != talk.at && !(shown == nil && keys.contains { next.contains($0) })
        let older = !other && firstMessage != nil && messages.first?.id != firstMessage
        shown = talk.at
        firstMessage = messages.first?.id
        guard next != keys || other else { return }

        // What is read stays where it is while earlier messages come in above it.
        let top = thread.indexPathsForVisibleRows?.compactMap { path -> (key: String, from: CGFloat)? in
            guard let key = threadData.itemIdentifier(for: path), key.hasPrefix("m"), next.contains(key) else { return nil }
            return (key, thread.rectForRow(at: path).minY - thread.contentOffset.y)
        }.first
        let had = Set(keys)
        let failed = made.contains { if case .failed = $0.kind { return !had.contains($0.key) }; return false }
        // A row that is going away may be asked for once more.
        rows = rows.filter { had.contains($0.key) }.merging(made.map { ($0.key, $0) }) { _, new in new }
        keys = next
        var all = NSDiffableDataSourceSnapshot<Int, String>()
        all.appendSections([0])
        all.appendItems(next, toSection: 0)
        threadData.apply(all, animatingDifferences: false)

        if older, let top, let path = threadData.indexPath(for: top.key) {
            thread.layoutIfNeeded()
            thread.scrollToRow(at: path, at: .top, animated: false)
            thread.contentOffset.y = thread.rectForRow(at: path).minY - top.from
        } else if other || atEnd { toEnd() }
        if failed, !other { UIAccessibility.post(notification: .announcement, argument: engine.labels["notSent"]) }
    }

    private func toEnd() {
        atEnd = true
        guard !keys.isEmpty, thread.bounds.height > 0, thread.numberOfSections > 0 else { return }
        let last = thread.numberOfRows(inSection: 0) - 1
        guard last >= 0 else { return }
        thread.layoutIfNeeded()
        thread.scrollToRow(at: IndexPath(row: last, section: 0), at: .bottom, animated: false)
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        // A change of height is not somebody scrolling.
        guard scrollView === thread, thread.bounds.height == threadHeight else { return }
        atEnd = thread.contentSize.height + thread.contentInset.bottom - thread.contentOffset.y - thread.bounds.height < 60
    }

    func announce(_ answers: [Message], in conversation: String) {
        guard !listing, conversation == engine.talk?.at else { return }
        // In one: the next announcement would cut off the one before.
        let all = answers.map { "\($0.name ?? engine.chat?.teamName ?? engine.labels["team"]): \($0.text)" }
        UIAccessibility.post(notification: .announcement, argument: all.joined(separator: "\n"))
    }

    // ---- cells --------------------------------------------------------------------------------------------------------------

    private func threadCell(_ table: UITableView, _ path: IndexPath, _ key: String) -> UITableViewCell {
        switch rows[key]?.kind {
        case .greeting(let text):
            return bubble(table, path, text, mine: false, waiting: false)
        case .message(let text, let mine, let waiting):
            return bubble(table, path, text, mine: mine, waiting: waiting)
        case .day(let text):
            let cell = table.dequeueReusableCell(withIdentifier: LineCell.name, for: path)
            (cell as? LineCell)?.show(text, .center, look)
            return cell
        case .by(let text, let mine):
            let cell = table.dequeueReusableCell(withIdentifier: LineCell.name, for: path)
            let rightToLeft = view.effectiveUserInterfaceLayoutDirection == .rightToLeft
            (cell as? LineCell)?.show(ChatText.line(text, rightToLeft: rightToLeft), mine ? .trailing : .leading, look)
            return cell
        case .failed(let id):
            let cell = table.dequeueReusableCell(withIdentifier: FailedCell.name, for: path)
            (cell as? FailedCell)?.show(engine.labels, look) { [weak self] in self?.engine.talk?.again(id) }
            return cell
        case .older, nil:
            let cell = table.dequeueReusableCell(withIdentifier: OlderCell.name, for: path)
            (cell as? OlderCell)?.show(engine.labels["older"], look, busy: loadingOlder) { [weak self] in self?.older() }
            return cell
        }
    }

    private func bubble(_ table: UITableView, _ path: IndexPath, _ text: String, mine: Bool, waiting: Bool) -> UITableViewCell {
        let cell = table.dequeueReusableCell(withIdentifier: mine ? BubbleCell.mine : BubbleCell.team, for: path)
        (cell as? BubbleCell)?.show(text, look, waiting: waiting)
        return cell
    }

    private func listCell(_ table: UITableView, _ path: IndexPath, _ key: String) -> UITableViewCell {
        let cell = table.dequeueReusableCell(withIdentifier: ConversationCell.name, for: path)
        if let c = conversations[key] { (cell as? ConversationCell)?.show(c, engine.labels, words, look) }
        return cell
    }

    // ---- what the user does --------------------------------------------------------------------------------------------------

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard tableView === list, let key = listData.itemIdentifier(for: indexPath), let id = conversations[key]?.id else { return }
        list.deselectRow(at: indexPath, animated: false)
        listing = false
        engine.talk?.open(id)          // and that draws
        UIAccessibility.post(notification: .screenChanged, argument: header.title)
    }

    // A text view takes only a slow tap for one on a link. This one is on the whole thread and takes every tap.
    @objc private func tapped(_ tap: UITapGestureRecognizer) {
        guard let path = thread.indexPathForRow(at: tap.location(in: thread)), let cell = thread.cellForRow(at: path) as? BubbleCell else { return }
        cell.tapped(tap)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { gestureRecognizer is UITapGestureRecognizer }

    private func showList() {
        view.endEditing(true)
        listing = true
        refresh()
        UIAccessibility.post(notification: .screenChanged, argument: header.title)
    }

    func showThread() {
        listing = false
        refresh()
    }

    private func begin() {
        listing = false
        engine.talk?.begin()
        composer.focus()
    }

    private func older() {
        guard !loadingOlder else { return }
        loadingOlder = true
        engine.talk?.older { [weak self] in
            guard let self else { return }
            self.loadingOlder = false
            for case let cell as OlderCell in self.thread.visibleCells { cell.free() }
        }
    }

    private func send() {
        let email = composer.asksEmail ? composer.email : nil
        guard !ChatText.trimmed(composer.text).isEmpty else { composer.focus(); return }
        guard engine.send(composer.text, email: email) else { composer.refuseEmail(); return }
        composer.text = ""
        composer.accepted()
        toEnd()
    }
}
#endif
