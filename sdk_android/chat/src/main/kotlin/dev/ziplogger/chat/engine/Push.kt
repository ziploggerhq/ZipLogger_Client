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
    /** Who the device is registered for: everything that, changed, needs another registration. */
    private val owner: () -> Pair<String, String?>,
    private val save: () -> Unit,
    private val failed: (Throwable) -> Unit,
) {
    private var token: String? = null
    private var leaving = listOf<String>()       // still to be told that nobody is there any more
    private var done: Any? = null
    private var refused = false
    private var busy = false
    private var again = false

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
        if (busy) { again = true; return }
        busy = true
        go({ e -> busy = false; failed(e) }) {
            do { again = false; run() } while (again)
            busy = false
        }
    }

    private suspend fun run() {
        for (t in leaving) {
            val r = tried("/engage/v1/push/unsubscribe") { JSONObject().put("endpoint", t) }
            if (!r.ok && !r.refused) return       // the next start, or coming back to the app, goes on from here
            leaving = leaving - t
            if (t == token) done = null
            save()
        }
        val t = token ?: return
        val (who, secret) = owner()
        val wanted = listOf(t, who, secret)
        if (refused || wanted == done) return
        val r = tried("/engage/v1/push/subscriptions") { JSONObject().put("endpoint", t).with("chatToken", secret).put("language", language()) }
        if (owner() != who to secret || token != t) { again = true; return }
        if (r.ok || r.refused) done = wanted
        // This workspace has no push. Not an error of the app, and not asked again before its next start.
        if (r.status == 403) refused = true
    }

    private suspend fun tried(path: String, body: () -> JSONObject): Answer {
        for (wait in longArrayOf(2_000, 6_000)) {
            val r = post(path, body())
            if (r.ok || r.refused) return r
            scheduler.pause(max(wait, r.retryAfterMs.coerceAtMost(60_000)))
        }
        return post(path, body())
    }
}
