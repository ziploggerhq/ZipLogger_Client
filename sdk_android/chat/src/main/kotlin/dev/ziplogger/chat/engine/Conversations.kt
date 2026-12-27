package dev.ziplogger.chat.engine

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import kotlin.math.max

internal data class Conversation(val id: String, val unread: Int, val preview: String?, val lastMessageAt: String?) {
    val time: Long = Times.parse(lastMessageAt) ?: 0

    fun json(): JSONObject = JSONObject().put("id", id).put("unread", unread).with("preview", preview).with("lastMessageAt", lastMessageAt)

    companion object {
        fun of(o: JSONObject) = Conversation(o.needed("id"), max(0, o.optInt("unread")), o.text("preview"), o.text("lastMessageAt"))
        fun all(a: JSONArray): List<Conversation> = List(a.length()) { of(a.getJSONObject(it)) }
    }
}

internal enum class Sending(val wire: String) { WAITING("sending"), FAILED("failed") }

/** `state` is null once ZipLogger has it. `n` is its place in the conversation. */
internal data class Message(val id: String, val n: Long, val mine: Boolean, val text: String, val at: String?, val name: String? = null, val state: Sending? = null) {
    fun json(): JSONObject = JSONObject().put("id", id).put("from", if (mine) "visitor" else "team").put("text", text).with("at", at).with("name", name).with("state", state?.wire)

    companion object {
        fun of(o: JSONObject) = Message(o.needed("id"), o.getLong("n"), o.needed("from") == "visitor", o.needed("text"), o.text("at"), o.text("name"))
    }
}

/** The secrets by user key, "" for nobody. A list of pairs, because a JSON object does not promise to keep the order. */
internal fun Shelf.tokens(): LinkedHashMap<String, String> {
    val all = LinkedHashMap<String, String>()
    val a = read()?.optJSONArray("tokens") ?: return all
    for (i in 0 until a.length()) {
        val pair = a.optJSONArray(i) ?: continue
        if (pair.length() == 2) all[pair.optString(0)] = pair.optString(1)
    }
    return all
}

internal data class Secret(val token: String, val earlier: String?)

/** Who is there. `key` is a short name for the signed-in user, null when nobody is. */
internal data class Who(val key: String?, val verified: Boolean)

/** `seeing`: the conversation that is on the screen, if one is. `awake`: the app is in the foreground. */
internal data class Screen(val open: Boolean, val seeing: String?, val awake: Boolean)

/**
 * What the chat knows and says to ZipLogger, without anything on the screen: the conversations of this user, what is still being
 * sent, and when to look for answers. It is sdk_browser/engage/conversations.js in Kotlin; a change belongs in both.
 *
 * A conversation is read back with a secret this device made, never with a user id: that is only what an app claims.
 */
internal class Conversations(
    private val secrets: Shelf,
    private val shelf: Shelf,
    private val post: suspend (path: String, body: JSONObject) -> Answer,
    private val who: () -> Who,
    private val screen: () -> Screen,
    private val newId: () -> String,
    private val scheduler: Scheduler,
    private val now: () -> Long,
    private val failed: (Throwable) -> Unit,
    private val changed: () -> Unit = {},
    private val arrived: (Conversation) -> Unit = {},
    private val secretChanged: () -> Unit = {},
    /** The team's messages that just came into a conversation that was read before. `arrived` can be earlier: the list knows of an answer before its words are here. */
    private val came: (conversation: String, answers: List<Message>) -> Unit = { _, _ -> },
) {
    private class Unsent(val id: String, var conversation: String, val text: String, val email: String?, val at: String, var moved: Boolean = false) {
        var state = Sending.WAITING
        var tries = 0
    }

    /** `read`: up to where nothing is missing; null until the first page was read. */
    private class Thread(var messages: List<Message> = emptyList(), var more: Boolean = false, var read: Long? = null)

    private class Reply<T>(val status: Int, val value: T?, val retryAfterMs: Long) {
        val ok get() = value != null
    }

    private var generation = 0
    private var rows = listOf<Conversation>()
    private val threads = HashMap<String, Thread>()
    private var unsent = listOf<Unsent>()
    private var at: String? = null
    private var timer: (() -> Unit)? = null
    private var listed = false
    private var listedAt = 0L
    private var delivered = 0
    private var failures = 0
    private var sending: Any? = null
    private var looking = false
    private var lookAgain = false
    private var stopped = false
    // Not before they can be read: see secret().
    private val tokens by lazy(LazyThreadSafetyMode.NONE) { secrets.tokens() }
    private var secretStored = true

    /** What is written and not sent. Saved with `keep()`. */
    var draft = ""

    init { reset() }

    /** Whoever is there now has other conversations. */
    fun reset() {
        generation++
        timer?.invoke()
        rows = emptyList()
        threads.clear()
        listed = false
        sending = null
        val kept = shelf.read()
        // Also the user who had no name until now: what they have open, and are writing, stays.
        val mine = kept?.takeIf { it.text("who") == null || it.text("who") == who().key }
        at = mine?.text("at")
        draft = mine?.text("draft") ?: ""
        // Written just before the app was closed. It has its id already, so sending it again is not a second message.
        val left = mine?.optJSONArray("unsent") ?: JSONArray()
        unsent = (0 until left.length()).mapNotNull { i ->
            val o = left.optJSONObject(i) ?: return@mapNotNull null
            try { Unsent(o.needed("id"), o.needed("conversation"), o.needed("text"), o.text("email"), o.needed("at"), o.flag("moved")) } catch (_: JSONException) { null }
        }
    }

    fun keep() {
        val left = JSONArray()
        for (m in unsent) left.put(JSONObject().put("id", m.id).put("conversation", m.conversation).put("text", m.text).with("email", m.email).put("at", m.at).put("moved", m.moved))
        shelf.write(JSONObject().with("who", who().key).with("at", at).put("draft", draft).put("unsent", left))
    }

    // ---- the secret ------------------------------------------------------------------------------------------------------

    private fun saveTokens() {
        while (tokens.keys.count { it != "" } > KEPT_USERS) tokens.remove(tokens.keys.first { it != "" })
        val a = JSONArray()
        for ((k, v) in tokens) a.put(JSONArray().put(k).put(v))
        secrets.write((secrets.read() ?: JSONObject()).put("tokens", a))
        secretStored = false
        secretChanged()
    }

    /** The secret of whoever is there, made when it is needed. What was written before signing in comes along (`earlier`). */
    fun secret(make: Boolean): Secret? {
        // There may be one that cannot be read right now. A new one in its place would be a stranger to all they wrote.
        if (!secrets.settled) return null
        val key = who().key ?: ""
        val nobodys = tokens[""]
        if (tokens[key] == null && key != "" && nobodys != null) {
            tokens[key] = nobodys
            tokens.remove("")
            saveTokens()
        }
        if (tokens[key] == null) {
            if (!make) return null
            tokens[key] = (newId() + newId()).filter { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' }
            saveTokens()
        }
        return Secret(tokens.getValue(key), if (key != "") tokens[""] else null)
    }

    /** Whether there can be anything to read: a user who never wrote costs no request. */
    private fun known() = secret(false) != null || who().verified

    private suspend fun <T : Any> ask(path: String, body: JSONObject, read: (JSONObject) -> T): Reply<T> {
        val of = generation
        secrets.settle()
        if (of != generation) return Reply(0, null, 0)
        val secret = secret(true)!!
        // Before ZipLogger hears of it: an app that is closed in this moment would be a stranger to its own conversation.
        if (!secretStored) {
            secrets.wait()
            if (of != generation) return Reply(0, null, 0)
            secretStored = true
        }
        val r = post("/engage/v1/chat/$path", body.put("token", secret.token).with("earlier", secret.earlier))
        // The connection went away in the middle of the answer, or something on the way answered in ZipLogger's place.
        val value = if (r.ok) try { r.data?.let(read) } catch (_: JSONException) { null } else null
        if (r.ok && value == null) return Reply(0, null, 0)
        if (r.ok && secret.earlier != null && tokens[""] == secret.earlier) { tokens.remove(""); saveTokens() }
        return Reply(r.status, value, r.retryAfterMs)
    }

    // ---- what the panel shows --------------------------------------------------------------------------------------------

    fun list(): List<Conversation> = rows
    fun unread(): Int = rows.sumOf { it.unread }
    fun current(): String? = at
    fun more(): Boolean = threads[at]?.more == true
    fun messages(): List<Message> = (threads[at]?.messages ?: emptyList()) + unsent.filter { it.conversation == at }.map { Message(it.id, Long.MAX_VALUE, true, it.text, it.at, state = it.state) }
    fun waiting(): Boolean = unsent.any { it.state == Sending.WAITING }

    fun open(id: String) {
        at = id
        // One the list does not know, from a notification: its messages are only asked for after the list has it.
        if (rows.none { it.id == id }) listedAt = 0
        keep()
        soon(0)
    }

    /** A new one. ZipLogger hears of it with the first message. */
    fun begin() { at = null; keep(); changed() }

    fun send(text: String, email: String? = null) {
        val conversation = at ?: newId().also { at = it }
        unsent = unsent + Unsent(newId(), conversation, text, email, Times.format(now()))
        draft = ""
        keep()
        changed()
        flush()
    }

    fun again(id: String) {
        val m = unsent.find { it.id == id } ?: return
        m.state = Sending.WAITING
        m.tries = 0
        changed()
        flush()
    }

    /** One after the other, so they arrive in the order they were written. */
    fun flush() {
        if (sending != null) return
        val mine = Any()
        sending = mine
        val of = generation
        go({ e -> failed(e); if (sending === mine) { sending = null; for (m in unsent) m.state = Sending.FAILED; changed() } }) {
            deliver(of)
            if (sending === mine) {          // else somebody else is there now, with their own
                sending = null
                if (waiting()) flush()
            }
        }
    }

    private suspend fun deliver(of: Int) {
        while (true) {
            val m = unsent.find { it.state == Sending.WAITING } ?: return
            val start = rows.none { it.id == m.conversation }
            val r = ask("messages", JSONObject().put("conversation", m.conversation).put("start", start).put("id", m.id).put("message", m.text).with("email", m.email)) {
                Conversation.of(it.getJSONObject("conversation")) to Message.of(it.getJSONObject("message"))
            }
            if (of != generation) return
            if (r.value != null) {
                val (conversation, message) = r.value
                delivered++
                unsent = unsent - m
                note(conversation)
                // Of a new one, the first page is read as a whole: there may be something before it.
                if (threads.containsKey(m.conversation)) merge(m.conversation, listOf(message)) else threads[m.conversation] = Thread(listOf(message))
                failures = 0
                keep()
                changed()
                soon(500)
                continue
            }
            // Its answer was lost, and a look at the thread found it there.
            if (m !in unsent) continue
            // Deleted by the team, or full: what the user wrote starts a new one.
            if ((r.status == 404 || r.status == 409) && !m.moved) {
                val old = m.conversation
                val next = newId()
                for (x in unsent) if (x.conversation == old) { x.conversation = next; x.moved = true }
                if (r.status == 404) forget(old)
                if (at == old || at == null) at = next
                keep()
                changed()
                continue
            }
            val passing = r.status == 0 || r.status >= 500 || (r.status == 429 && r.retryAfterMs in 1..10_000)
            if (passing && m.tries < RETRY_MS.size) {
                scheduler.pause(max(RETRY_MS[m.tries++], r.retryAfterMs))
                if (of != generation) return
                continue
            }
            // The ones after it would arrive without it: they wait for the user too.
            for (x in unsent) if (x.conversation == m.conversation) x.state = Sending.FAILED
            keep()
            changed()
        }
    }

    // ---- looking for answers ---------------------------------------------------------------------------------------------

    private fun note(c: Conversation) {
        val had = rows.find { it.id == c.id }
        rows = (listOf(c) + rows.filter { it.id != c.id }).sortedByDescending { it.time }
        if (had != null && c.unread > had.unread) arrived(c)
    }

    private fun forget(id: String) {
        rows = rows.filter { it.id != id }
        threads.remove(id)
        if (at == id) { at = null; keep() }
    }

    private fun merge(id: String, messages: List<Message>): List<Message> {
        val t = threads.getOrPut(id) { Thread() }
        val have = t.messages.mapTo(HashSet()) { it.id }
        val fresh = messages.filter { it.id !in have }
        // Its own answer is late or lost, but there it is: not shown twice, and not sent again after a restart.
        val there = messages.mapTo(HashSet()) { it.id }
        if (unsent.any { it.id in there }) { unsent = unsent.filter { it.id !in there }; keep() }
        if (fresh.isNotEmpty()) t.messages = (t.messages + fresh).sortedBy { it.n }
        return fresh
    }

    fun soon(ms: Long) {
        timer?.invoke()
        timer = scheduler.later(ms) { look() }
    }

    /** How long until the next look; null = not before something happens. */
    private fun pause(): Long? {
        val s = screen()
        if (!s.awake || !known()) return null
        if (failures > 0) return backoffMs(failures)
        if (s.open) return if (at != null) 4_000 else 10_000
        val last = rows.firstOrNull()?.let { now() - it.time } ?: return null
        return if (last < DAY / 24) 30_000 else if (last < 14 * DAY) 120_000 else null
    }

    fun look() {
        if (looking) { lookAgain = true; return }
        looking = true
        val of = generation
        go({ e -> looking = false; failed(e); if (!stopped && of == generation) { failures++; pause()?.let(::soon) } }) {
            val r = once(of)
            looking = false
            if (!stopped) {
                if (of != generation) {
                    // Somebody else is there now, and this answer was not for them.
                    lookAgain = false
                    soon(0)
                } else {
                    failures = if (r == null || r.ok) 0 else failures + 1
                    val wait = if (lookAgain) 0 else pause()
                    lookAgain = false
                    // Refused for good (switched off, a key that ended): not every few seconds.
                    if (wait != null) soon(if (r == null || r.ok) wait else maxOf(wait, r.retryAfterMs, if (r.status in 400..499 && r.status != 429) 900_000 else 0))
                }
            }
        }
    }

    /** Null: there was nothing to ask. */
    private suspend fun once(of: Int): Reply<*>? {
        if (!known() || !screen().awake) return null
        val s = screen()
        var r: Reply<*>? = null
        // The list while the panel is closed, and now and then for the other conversations; the thread while it is read.
        if (!s.open || s.seeing == null || !listed || now() - listedAt > 30_000) r = lookAtList(of)
        if ((r == null || r.ok) && of == generation && s.open && s.seeing != null && rows.any { it.id == s.seeing }) r = lookAtThread(s.seeing, of)
        return r
    }

    private suspend fun lookAtList(of: Int): Reply<*> {
        val before = delivered
        val r = ask("conversations", JSONObject()) { Conversation.all(it.getJSONArray("conversations")) }
        if (r.value == null || of != generation) return r
        // Something was sent meanwhile, and a conversation it started may be missing here.
        if (before != delivered) { lookAgain = true; return r }
        val had = rows.associate { it.id to it.unread }
        rows = r.value
        for (c in rows) if ((listed || c.id in had) && c.unread > (had[c.id] ?: 0)) arrived(c)
        listed = true
        listedAt = now()
        val open = at
        if (open != null && rows.none { it.id == open } && unsent.none { it.conversation == open }) forget(open)
        changed()
        return r
    }

    private class Page(val conversation: Conversation, val messages: List<Message>, val more: Boolean)

    private suspend fun lookAtThread(id: String, of: Int, before: Long? = null): Reply<*> {
        val had = threads[id]
        // Up to where nothing is missing. Not the last message: the user's own may have come after an answer nobody fetched yet.
        val whole = had?.read == null
        val after = if (before != null) null else had?.read
        val r = ask("thread", JSONObject().put("conversation", id).with("after", after).with("before", before).put("read", before == null)) {
            val a = it.getJSONArray("messages")
            Page(Conversation.of(it.getJSONObject("conversation")), List(a.length()) { i -> Message.of(a.getJSONObject(i)) }, it.flag("more"))
        }
        if (of != generation) return r
        if (r.status == 404) { forget(id); changed(); return Reply(200, Unit, 0) }
        val page = r.value ?: return r
        val unread = rows.find { it.id == id }?.unread ?: 0
        val newest = had?.read ?: had?.messages?.lastOrNull()?.n
        val fresh = merge(id, page.messages)
        val t = threads.getValue(id)
        if (before == null) t.read = max(t.read ?: 0, page.messages.lastOrNull()?.n ?: 0)
        if (before != null || whole) t.more = page.more
        rows = rows.map { if (it.id == id) page.conversation else it }
        // What the list called unread was told of already; what was there before the app was opened is not news.
        val answers = if (newest != null && before == null) fresh.filter { !it.mine && it.n > newest }.sortedBy { it.n } else emptyList()
        if (unread == 0 && answers.isNotEmpty()) arrived(page.conversation)
        if (fresh.isNotEmpty() || unread > 0) changed()
        if (answers.isNotEmpty()) came(id, answers)
        // More than one page arrived since.
        return if (after != null && page.more) lookAtThread(id, of) else r
    }

    /** `done` is told when they are here, or could not be had. */
    fun older(done: () -> Unit = {}) {
        val id = at
        val first = threads[id]?.messages?.firstOrNull()?.n
        go({ e -> failed(e); done() }) {
            if (id != null && first != null) lookAtThread(id, generation, first)
            done()
            changed()
        }
    }

    fun stop() { stopped = true; generation++; timer?.invoke() }

    private companion object {
        const val KEPT_USERS = 5
        const val DAY = 86_400_000L
        val RETRY_MS = longArrayOf(2_000, 6_000)
    }
}
