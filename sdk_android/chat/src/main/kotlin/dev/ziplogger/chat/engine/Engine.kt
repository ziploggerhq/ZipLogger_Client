package dev.ziplogger.chat.engine

import org.json.JSONObject
import java.security.MessageDigest
import kotlin.math.max

/** What the chat is made with. */
internal class Setup(val apiKey: String, val endpoint: String, val appVersion: String?)

/** The three documents the engine keeps. `secrets` is the encrypted one. */
internal class Shelves(val state: Shelf, val answer: Shelf, val chat: Shelf, val secrets: Shelf)

/** The panel, while it is there. */
internal interface ChatView {
    /** Which conversation is on the screen; null for the list and for a new one. */
    val seeing: String?
    val visible: Boolean
    fun changed()
    /** Something was opened from outside, by the app or a notification: a list that is on the screen is left. */
    fun opened()
    /** The team's messages that just came into the conversation on the screen, in their order. Never empty. */
    fun arrived(answers: List<Message>)
    fun close()
}

/** Who the user is, whether there is a chat, and the chat itself. All of it on one thread, and nothing of Android in it. */
internal class Engine(
    private val setup: Setup,
    private val shelves: Shelves,
    private val transport: Transport,
    private val scheduler: Scheduler,
    private val newId: () -> String,
    private val now: () -> Long,
    private val language: () -> String,
    private val timeZone: () -> String,
    private val warn: (String) -> Unit,
    private val failed: (Throwable) -> Unit,
    private val unreadChanged: (Int) -> Unit = {},
    private val availableChanged: (Boolean) -> Unit = {},
) {
    /** The last good answer of `bootstrap`, for `who`. */
    private class Workspace(val who: String, val at: Long, val data: JSONObject) {
        val chat: JSONObject? = data.optJSONObject("chat")?.takeIf { data.flag("enabled") }
        val theme: JSONObject? = data.optJSONObject("theme")
        val verified = data.optJSONObject("identity")?.flag("verified") == true
        val ttlMs = data.optLong("ttlSeconds", 300).coerceIn(30, 86_400) * 1000
    }

    private val anonymousId: String
    private var userId: String?
    private var traits: JSONObject
    private var userHash: String?
    private var workspace: Workspace?
    private var talk: Conversations? = null
    private var generation = 0
    private var asked = false
    private var asking = false
    private var askAgain = false
    private var failures = 0
    private var timer: (() -> Unit)? = null
    private var awake = false
    private var stopped = false
    private var refusalTold = false
    private var toldUnread = 0
    private var toldAvailable = false
    private val push: Push

    var view: ChatView? = null
        set(value) { field = value; if (!stopped) talk?.soon(if (value == null) 1000 else 0) }

    /** Changes when the box has to show other words than the ones the user wrote in it. */
    var draftVersion = 0
        private set

    /** Goes up each time something was opened from outside, for a panel that is made only after that. */
    var openVersion: Int = 0
        private set

    init {
        val state = shelves.state.read()
        anonymousId = state?.text("anonymousId") ?: newId()
        userId = state?.text("userId")
        traits = state?.optJSONObject("traits") ?: JSONObject()
        userHash = shelves.secrets.read()?.text("userHash")
        workspace = shelves.answer.read()?.takeIf { it.text("key") == short(setup.apiKey) }?.let { o -> o.optJSONObject("data")?.let { Workspace(o.text("who") ?: "", o.optLong("at"), it) } }
        push = Push({ path, body -> post(path, body) }, scheduler, language, ::owner, ::saveState, failed)
        push.load(state?.optJSONObject("push"))
        if (state?.text("anonymousId") == null) saveState()
    }

    fun start(foreground: Boolean) {
        awake = foreground
        if (!shelves.secrets.settled) shelves.secrets.whenSettled(::secretsRead)
        syncChat()
        push.sync()
        askSoon(0)
    }

    fun stop() { stopped = true; generation++; timer?.invoke(); push.stop(); talk?.stop(); talk = null; view?.close() }

    /** The encrypted document could not be read at the start, and now it was. Until then nobody was asked anything in the user's name. */
    private fun secretsRead() {
        if (stopped) return
        // Also right when the app said who it is meanwhile: what was written since stands in it.
        userHash = shelves.secrets.read()?.text("userHash")
        push.sync()
        askSoon(0)
        talk?.soon(0)
    }

    // ---- who is there --------------------------------------------------------------------------------------------------------

    private fun me() = userId?.let { "u:" + short(it) } ?: "a"
    private fun saveState() { shelves.state.write(JSONObject().put("anonymousId", anonymousId).with("userId", userId).put("traits", traits).put("push", push.json())) }
    // "None" is written down too, so that an older one that is read late does not come back.
    private fun saveHash() { shelves.secrets.write((shelves.secrets.read() ?: JSONObject()).put("userHash", userHash ?: JSONObject.NULL)) }

    fun identify(id: String, hash: String?, more: JSONObject) {
        val same = id == userId
        val other = userId != null && !same       // somebody else, not a user without a name who signed in
        val next = if (other) JSONObject() else JSONObject(traits.toString())
        for (k in more.keys()) next.put(k, more.get(k))
        val nextHash = hash ?: if (same) userHash else null
        // Apps say who it is at every start. What is known already costs nothing.
        if (same && nextHash == userHash && next.toString() == traits.toString()) return
        if (other) push.left()
        userId = id
        traits = next
        // The one of somebody else can still be in a document that was not read yet.
        if (nextHash != userHash || (!same && !shelves.secrets.settled)) { userHash = nextHash; saveHash() }
        saveState()
        userChanged(same)
    }

    fun logout() {
        if (userId == null) return
        push.left()
        userId = null
        traits = JSONObject()
        userHash = null
        saveHash()
        saveState()
        userChanged(false)
        if (talk == null) shelves.chat.write(JSONObject())
    }

    fun setPushToken(token: String?) { push.set(token) }

    private fun userChanged(same: Boolean) {
        generation++
        if (!same) {
            talk?.reset()
            // What the one before had not sent does not stay on this device.
            talk?.keep()
            draftVersion++
            changed()
            talk?.soon(300)
        }
        push.sync()
        askSoon(50)
    }

    // ---- talking to ZipLogger ------------------------------------------------------------------------------------------------

    private suspend fun post(path: String, body: JSONObject): Answer =
        transport.ask(path, body.put("anonymousId", anonymousId).with("userId", userId).with("userHash", if (userId != null) userHash else null).put("platform", "android").with("appVersion", setup.appVersion))

    private fun askSoon(ms: Long) {
        timer?.invoke()
        timer = scheduler.later(ms, ::ask)
    }

    private fun ask() {
        // Notifications also start the process. Nobody looks at it then, and there is nothing to ask for.
        if (stopped || !awake || !shelves.secrets.settled) return
        if (asking) { askAgain = true; return }
        asking = true
        go({ e -> asking = false; failed(e) }) {
            askOnce()
            asking = false
            if (askAgain) { askAgain = false; askSoon(0) }
        }
    }

    private suspend fun askOnce() {
        val of = generation
        val who = me()
        val r = post("/engage/v1/bootstrap", JSONObject().put("language", language()).put("timeZone", timeZone()).with("traits", traits.takeIf { it.length() > 0 }))
        if (stopped || of != generation) return       // somebody else signed in meanwhile
        val d = r.data
        if (!r.ok || d == null) {
            failures++
            asked = false
            askSoon(if (r.refused) 900_000 else max(r.retryAfterMs, backoffMs(failures)))
            return
        }
        failures = 0
        asked = true
        if (d.optJSONObject("identity")?.flag("refused") == true && !refusalTold) {
            refusalTold = true
            warn("This workspace only accepts signed user ids, and the signature is missing or wrong. The user is treated as nobody in particular. See identify(userId, userHash).")
        }
        // Only what the chat needs: the rest of the answer is for modules this SDK does not have.
        val kept = JSONObject()
        for (k in arrayOf("enabled", "ttlSeconds", "theme", "chat", "identity")) if (!d.isNull(k)) kept.put(k, d.get(k))
        val proven = kept.optJSONObject("identity")?.flag("verified") == true && !verified()
        workspace = Workspace(who, now(), kept)
        shelves.answer.write(JSONObject().put("key", short(setup.apiKey)).put("who", who).put("at", now()).put("data", kept))
        // Whoever is proven to be somebody now may have conversations from another device.
        if (!syncChat() && proven) talk?.soon(0)
        if (talk?.waiting() == true) talk?.flush()
        changed()
    }

    private fun verified() = workspace?.let { it.verified && it.who == me() } == true

    fun foreground(on: Boolean) {
        if (on == awake || stopped) return
        awake = on
        if (!on) return
        val w = workspace
        if (!asked || w == null || now() - w.at !in 0..w.ttlMs) askSoon(0)
        talk?.soon(0)
        push.sync()
    }

    // ---- the chat ------------------------------------------------------------------------------------------------------------

    val available get() = !stopped && workspace?.chat != null
    val unread get() = talk?.unread() ?: 0
    val chat: JSONObject? get() = workspace?.chat
    val theme: JSONObject? get() = workspace?.theme
    /** What the workspace chose for mobile apps. */
    val wantsWeb get() = chat?.text("appLook") == "web"
    val signedIn get() = userId != null

    /** Follows what the workspace has switched on. True when the chat was made just now. */
    private fun syncChat(): Boolean {
        if (!available) {
            talk?.stop()
            talk = null
            view?.close()
            changed()
            return false
        }
        if (talk != null) return false
        val t = Conversations(
            shelves.secrets, shelves.chat, { path, body -> post(path, body) }, { Who(userId?.let(::short), verified()) },
            { view.let { Screen(it?.visible == true, it?.seeing, awake) } }, newId, scheduler, now, failed, ::changed, secretChanged = { push.sync() }, came = ::came,
        )
        talk = t
        if (t.waiting()) t.flush()
        t.soon(0)
        push.sync()
        changed()
        return true
    }

    /** Whom the device is registered for, and the secret that ties it to their conversations. Null while the secrets cannot be read. */
    private fun owner(): Pair<String, String?>? {
        if (!shelves.secrets.settled) return null
        val t = talk
        // Without a chat right now the one that is stored: a registration without it would untie the device.
        val secret = if (t != null) t.secret(false)?.token else shelves.secrets.tokens()[userId?.let(::short) ?: ""]
        return me() + "|" + (userHash ?: "") to secret
    }

    private fun changed() {
        view?.changed()
        if (available != toldAvailable) { toldAvailable = available; availableChanged(toldAvailable) }
        if (unread != toldUnread) { toldUnread = unread; unreadChanged(toldUnread) }
    }

    private fun came(conversation: String, answers: List<Message>) {
        val v = view ?: return
        if (v.visible && v.seeing == conversation) v.arrived(answers)
    }

    /** Before the panel is shown. False when there is no chat. */
    fun open(message: String?, conversation: String?): Boolean {
        val t = talk ?: return false
        if (conversation != null) t.open(conversation) else if (t.current() == null && t.list().size == 1) t.open(t.list()[0].id)
        if (message != null) { t.draft = message.take(MAX_TEXT); t.keep(); draftVersion++ }
        openVersion++
        view?.opened()
        return true
    }

    fun current(): String? = talk?.current()
    fun list(): List<Conversation> = talk?.list() ?: emptyList()
    fun messages(): List<Message> = talk?.messages() ?: emptyList()
    fun more(): Boolean = talk?.more() == true
    /** Asked once, of somebody the app has not named, with their first message. */
    fun wantsEmail(): Boolean = chat?.flag("askEmail") == true && userId == null && messages().isEmpty()

    fun draft(): String = talk?.draft ?: ""
    fun keepDraft(text: String) { talk?.let { if (it.draft != text) { it.draft = text.take(MAX_TEXT); it.keep() } } }

    fun show(id: String) { if (list().any { it.id == id }) talk?.open(id) }
    fun begin() { talk?.begin() }
    fun send(text: String, email: String?) {
        val words = text.trim().take(MAX_TEXT)
        if (words.isNotEmpty()) talk?.send(words, email?.trim()?.takeIf { it.isNotEmpty() && Email.ok(it) && wantsEmail() })
    }
    fun again(id: String) { talk?.again(id) }
    fun older(done: () -> Unit) { talk?.older(done) ?: done() }
    /** The conversation on the screen is another one, or the panel came back into view. */
    fun looked() { talk?.soon(0) }

    companion object {
        const val MAX_TEXT = 5000
        /** A name for something that must not be written down as it is. */
        fun short(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).take(12).joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
    }
}
