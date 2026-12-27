package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.Conversations
import dev.ziplogger.chat.engine.Scheduler
import dev.ziplogger.chat.engine.Screen
import dev.ziplogger.chat.engine.Shelf
import dev.ziplogger.chat.engine.Times
import dev.ziplogger.chat.engine.Who
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.Continuation
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

/** Goes through text, as a file does: nothing is shared with whoever wrote it. */
internal class Memory(var text: String? = null) : Shelf {
    override fun read() = text?.let(::JSONObject)
    override fun write(value: JSONObject) { text = value.toString() }
    /** When not null, storing takes until the test runs these. */
    var slow: ArrayList<() -> Unit>? = null
    override fun stored(done: () -> Unit) { slow?.add(done) ?: done() }
}

/** Time only passes when the test says so. */
internal class Timers : Scheduler {
    private class Timer(val ms: Long, val task: () -> Unit)
    private val all = ArrayList<Timer>()
    override fun later(ms: Long, task: () -> Unit): () -> Unit { val t = Timer(ms, task); all.add(t); return { all.remove(t) } }
    fun waiting() = all.map { it.ms }
    /** Runs what waits, and says how long it would have waited. */
    fun run(): List<Long> { val now = all.toList(); all.clear(); for (t in now) t.task(); return now.map { it.ms } }
}

internal class Call(val path: String, val body: JSONObject) {
    fun text(k: String): String? = if (body.has(k)) body.getString(k) else null
    fun long(k: String): Long? = if (body.has(k)) body.getLong(k) else null
}

/** A server that answers what `handle` says; null is an answer that does not come (until `free`). Answers arrive with `settle`. */
internal class Wire(private val handle: (Call) -> Answer?) {
    val calls = ArrayList<Call>()
    private val arriving = ArrayDeque<() -> Unit>()
    private val held = ArrayDeque<Continuation<Answer>>()

    suspend fun post(path: String, body: JSONObject): Answer = suspendCoroutine { c ->
        val call = Call(path.substringAfterLast('/'), JSONObject(body.toString()))
        calls.add(call)
        val a = handle(call)
        if (a == null) held.add(c) else arriving.add { c.resume(a) }
    }
    fun free(a: Answer) { held.removeFirst().resume(a); settle() }
    fun settle() { while (true) (arriving.removeFirstOrNull() ?: return)() }
    fun paths() = calls.map { it.path }
}

internal fun ok(data: JSONObject) = Answer(200, data)
internal fun row(id: String, unread: Int = 0, at: String = "2026-12-26T09:59:00Z"): JSONObject = JSONObject().put("id", id).put("status", "open").put("unread", unread).put("lastFrom", "visitor").put("preview", "x").put("lastMessageAt", at)
internal fun message(n: Long, id: String, from: String, text: String): JSONObject = JSONObject().put("n", n).put("id", id).put("from", from).put("text", text).put("at", "2026-12-26T10:00:00Z")
internal fun list(vararg rows: JSONObject) = ok(JSONObject().put("conversations", JSONArray(rows.toList())))
internal fun page(id: String, messages: List<JSONObject> = emptyList(), more: Boolean = false) = ok(JSONObject().put("conversation", row(id)).put("messages", JSONArray(messages)).put("more", more))
internal fun saved(c: Call, n: Long = 1, unread: Int = 0) = ok(JSONObject().put("conversation", row(c.text("conversation")!!, unread)).put("message", message(n, c.text("id")!!, "visitor", c.text("message")!!)))

internal class Chat(var user: String? = null, val secrets: Memory = Memory(), val shelf: Memory = Memory(), handle: (Call) -> Answer?) {
    var verified = false
    var open = true
    var awake = true
    var now = Times.parse("2026-12-26T10:00:00Z")!!
    var arrived: String? = null
    val problems = ArrayList<Throwable>()
    private var n = 0
    val timers = Timers()
    val wire = Wire(handle)
    val c: Conversations = Conversations(
        secrets, shelf, wire::post, { Who(user, verified) }, { Screen(open, if (open) current() else null, awake) }, { "id-${(++n).toString().padStart(4, '0')}-abcdefghijkl" },
        timers, { now }, { problems.add(it) }, arrived = { arrived = it.id },
    )
    private fun current(): String? = c.current()
    val calls get() = wire.calls
    fun sent() = calls.filter { it.path == "messages" }
    fun settle() = wire.settle()
    fun pass(): List<Long> { val w = timers.run(); settle(); return w }
    fun look() { c.look(); settle() }
    fun send(text: String, email: String? = null) { c.send(text, email); settle() }
    fun waiting() = timers.waiting()
    fun shown() = c.messages().map { it.text to it.state?.wire }
}
