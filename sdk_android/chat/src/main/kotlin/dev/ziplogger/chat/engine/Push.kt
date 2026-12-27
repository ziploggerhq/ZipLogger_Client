package dev.ziplogger.chat.engine

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max

/**
 * Tells ZipLogger which device may get notifications, and for whom. What ties the device to conversations is the chat's secret
 * (`chatToken`): a user id alone never makes a device get anybody's answers.
 */
internal class Push(
    private val post: suspend (path: String, body: JSONObject) -> Answer,
    private val scheduler: Scheduler,
    private val language: () -> String,
    /** Who the device is registered for: everything that, changed, needs another registration. Null while that is not known. */
    private val owner: () -> Pair<String, String?>?,
    private val save: () -> Unit,
    private val failed: (Throwable) -> Unit,
) {
    private var token: String? = null
    private var leaving = listOf<String>()       // still to be told that nobody is there any more
    private var done: Any? = null
    private var refused = false
    private var busy = false
    private var again = false
    private var failures = 0
    private var timer: (() -> Unit)? = null
    private var stopped = false

    fun load(o: JSONObject?) {
        token = o?.text("token")
        val a = o?.optJSONArray("leaving") ?: return
        leaving = List(a.length()) { a.optString(it) }
    }
    fun json(): JSONObject = JSONObject().with("token", token).put("leaving", JSONArray(leaving))

    fun set(value: String?) {
        val old = token
        if (value == null && old != null) leaving = (leaving + old).distinct()
        if (value != old) { token = value; save() }
        sync()
    }

    /** Whoever was signed in is not any more: their answers must not arrive here, also when this phone is offline right now. */
    fun left() {
        val t = token ?: return
        leaving = (leaving + t).distinct()
        save()
        sync()
    }

    fun sync() {
        if (stopped) return
        if (busy) { again = true; return }
        timer?.invoke()
        timer = null
        busy = true
        go({ e -> busy = false; failed(e) }) {
            var r: Answer?
            do { again = false; r = run() } while (r == null && again)
            busy = false
            // Without this it would wait until the app is opened the next time, and answers to somebody who signed out arrive until then.
            if (r != null && !stopped) timer = scheduler.later(max(r.retryAfterMs, backoffMs(++failures)), ::sync)
        }
    }

    fun stop() { stopped = true; timer?.invoke(); timer = null }

    /** Null when ZipLogger knows everything, or said no for good; else the answer that did not come. */
    private suspend fun run(): Answer? {
        for (t in leaving) {
            val r = post("/engage/v1/push/unsubscribe", JSONObject().put("endpoint", t))
            if (stopped) return null
            if (!r.ok && !r.refused) return r
            failures = 0
            leaving = leaving - t
            if (t == token) done = null
            save()
        }
        val t = token ?: return null
        val who = owner() ?: return null
        val wanted = t to who
        if (refused || wanted == done) return null
        val r = post("/engage/v1/push/subscriptions", JSONObject().put("endpoint", t).with("chatToken", who.second).put("language", language()))
        if (stopped) return null
        if (!r.ok && !r.refused) return r
        failures = 0
        // This workspace has no push. Not an error of the app, and not asked again before its next start.
        if (r.status == 403) refused = true
        if (owner() != who || token != t) again = true else done = wanted
        return null
    }
}
