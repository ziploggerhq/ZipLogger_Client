package dev.ziplogger.chat.engine

import org.json.JSONException
import org.json.JSONObject
import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.resume
import kotlin.coroutines.startCoroutine
import kotlin.coroutines.suspendCoroutine
import kotlin.math.min

// What the engine needs from the outside. Everything here is called, and answers, on one thread: the app's main thread.
// `suspend` is only the language's own; kotlinx.coroutines is not used, so an app gets no dependency from it.

/** What ZipLogger said. Status 0: nothing, or nothing that can be read. */
internal class Answer(val status: Int, val data: JSONObject? = null, val retryAfterMs: Long = 0) {
    val ok get() = status in 200..299
    /** Said no for good: asking the same again in a moment changes nothing. */
    val refused get() = status in 400..499 && status != 429
}

internal fun interface Transport { fun post(path: String, body: JSONObject, done: (Answer) -> Unit) }

internal interface Scheduler {
    /** Runs `task` after `ms`, unless what it returns is run before. */
    fun later(ms: Long, task: () -> Unit): () -> Unit
}

/** One small JSON document that outlives the process. Reading is from memory; a write that fails is reported by whoever writes. */
internal interface Shelf {
    fun read(): JSONObject?
    fun write(value: JSONObject)
    /** Tells `done` when what was written until now is stored, or could not be. */
    fun stored(done: () -> Unit)
    /** False while there is something stored that could not be read yet. `read` has only what was written since, and the rest comes to it. */
    val settled: Boolean
    /** Tells `done` when that is over. */
    fun whenSettled(done: () -> Unit)
}

internal suspend fun Transport.ask(path: String, body: JSONObject): Answer = suspendCoroutine { c -> post(path, body) { c.resume(it) } }

internal suspend fun Scheduler.pause(ms: Long) { suspendCoroutine<Unit> { c -> later(ms) { c.resume(Unit) } } }

internal suspend fun Shelf.wait() { suspendCoroutine<Unit> { c -> stored { c.resume(Unit) } } }

internal suspend fun Shelf.settle() { if (!settled) suspendCoroutine<Unit> { c -> whenSettled { c.resume(Unit) } } }

/** How long to wait after so many failures, one after the other: 5 seconds, doubling, up to 5 minutes. */
internal fun backoffMs(failures: Int): Long = min(300_000L, 5_000L shl min(failures - 1, 10))

/** Starts something that waits for answers. What goes wrong in it is told to `failed` and never thrown into the app. */
internal fun go(failed: (Throwable) -> Unit, block: suspend () -> Unit) {
    block.startCoroutine(Continuation(EmptyCoroutineContext) { r -> r.exceptionOrNull()?.let(failed) })
}

// org.json on Android turns a JSON null into the text "null".
internal fun JSONObject.text(key: String): String? = if (isNull(key)) null else opt(key) as? String
internal fun JSONObject.needed(key: String): String = text(key) ?: throw JSONException("No $key")
internal fun JSONObject.flag(key: String): Boolean = opt(key) == true
internal fun JSONObject.with(key: String, value: Any?): JSONObject = if (value == null) this else put(key, value)
