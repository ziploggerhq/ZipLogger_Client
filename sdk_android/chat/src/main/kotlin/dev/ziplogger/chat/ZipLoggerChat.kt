package dev.ziplogger.chat

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import dev.ziplogger.chat.engine.Engine
import org.json.JSONObject
import java.io.Closeable
import java.util.concurrent.CopyOnWriteArraySet

/**
 * The two-way chat of ZipLogger Engage in an Android app. Call everything on the main thread; listeners are called there too.
 * Nothing here throws into the app, also not for a null from Java: what goes wrong is in logcat under `ZipLoggerChat`, without
 * anything a user wrote.
 */
public object ZipLoggerChat {
    internal const val TAG = "ZipLoggerChat"
    private const val CONVERSATION = "zl_chat"

    private val main = Handler(Looper.getMainLooper())
    private val unreadListeners = CopyOnWriteArraySet<UnreadListener>()
    private val availableListeners = CopyOnWriteArraySet<AvailableListener>()
    // Its context is the application's, which lives as long as this does.
    @SuppressLint("StaticFieldLeak")
    @Volatile internal var runtime: Runtime? = null
        private set

    /** Answers the user has not seen. For a badge on the app's own button. */
    @JvmStatic
    @Volatile
    public var unread: Int = 0
        private set

    /** Whether the workspace has the chat switched on. Hide the button that opens it when not. */
    @JvmStatic
    @Volatile
    public var isAvailable: Boolean = false
        private set

    @JvmStatic
    public val isOpen: Boolean get() = runtime?.activity != null

    /** Best in `Application.onCreate`. `apiKey` is a public key (`zk_…`). Called again with other values, it replaces the first call. */
    @JvmStatic
    @JvmOverloads
    public fun start(context: Context, apiKey: String, options: ZipLoggerChatOptions = ZipLoggerChatOptions()): Unit = onMain {
        if (orNull(context) == null) { Log.e(TAG, "Not started: the context is missing"); return@onMain }
        val all = Settings.of(context, orNull(apiKey) ?: "", orNull(options) ?: ZipLoggerChatOptions())
        val settings = all.copy(labels = all.labels.filter { orNull(it.key) != null && orNull(it.value) != null })
        val problem = settings.problem()
        if (problem != null) { Log.e(TAG, "Not started: $problem"); return@onMain }
        if (runtime?.settings == settings) return@onMain
        val waiting = runtime?.stop() ?: emptyList()
        runtime = Runtime(context.applicationContext ?: context, settings, ::tellUnread, ::tellAvailable, waiting).also { it.start() }
    }

    /**
     * Who is signed in. `userHash` is the lower-case hex HMAC-SHA256 of `userId` that your server makes with the identity secret of the
     * workspace: with it the user finds their conversations on every device. `traits`: texts, numbers and booleans your team sees.
     */
    @JvmStatic
    @JvmOverloads
    public fun identify(userId: String, userHash: String? = null, name: String? = null, email: String? = null, traits: Map<String, Any?> = emptyMap()): Unit = whenReady("identify") { engine ->
        val id = orNull(userId)?.trim() ?: ""
        if (id.isEmpty() || id.length > 200) { Log.e(TAG, "identify: a user id has 1 to 200 characters"); return@whenReady }
        val more = JSONObject()
        for ((k, v) in orNull(traits) ?: emptyMap()) if (orNull(k) != null && (v is String || v is Boolean || v is Number)) more.put(k, if (v is Double && !v.isFinite() || v is Float && !v.isFinite()) continue else v)
        name?.let { more.put("name", it) }
        email?.let { more.put("email", it) }
        engine.identify(id, userHash?.trim()?.takeIf { it.isNotEmpty() }, more)
    }

    /** Nobody is signed in. Their conversations are not shown any more, and this device gets no notifications about them. */
    @JvmStatic
    public fun logout(): Unit = whenReady("logout") { it.logout() }

    /**
     * Opens the chat. `message` is put in the box, not sent. False, and nothing is shown, when there is no chat (see [isAvailable]) or
     * the phone was not unlocked since it started.
     */
    @JvmStatic
    @JvmOverloads
    public fun open(from: Context, message: String? = null): Boolean = answer("open") { r ->
        if (orNull(from) == null) { Log.w(TAG, "open: the context is missing"); return@answer false }
        r.engine()?.open(message, null) == true && r.show(from)
    }

    @JvmStatic
    public fun close(): Unit = onMain { runtime?.activity?.finish() }

    /** Called when [unread] changes, until what is returned is closed. */
    @JvmStatic
    public fun onUnreadChange(listener: UnreadListener): Closeable = listen(unreadListeners, listener)

    /** Called when [isAvailable] changes, until what is returned is closed. */
    @JvmStatic
    public fun onAvailableChange(listener: AvailableListener): Closeable = listen(availableListeners, listener)

    /** The app's token from Firebase Cloud Messaging, each time there is one; null to stop. This SDK never asks for the permission. */
    @JvmStatic
    public fun setPushToken(token: String?): Unit = whenReady("setPushToken") { it.setPushToken(token?.trim()?.takeIf { t -> t.isNotEmpty() }) }

    /**
     * For the intent of an activity that a notification opened. True when the notification is about the chat; that conversation is
     * opened then. False when the app was started anew from the list of recent apps.
     *
     * Call it in `onNewIntent`, and in `onCreate` only when the saved state is null: an activity that Android makes again gets the
     * intent of its first start again, and the chat would open once more.
     */
    @JvmStatic
    public fun handleNotification(intent: Intent?, from: Context): Boolean {
        if (intent == null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        val id = try { intent.getStringExtra(CONVERSATION) } catch (e: RuntimeException) { report(e); null } ?: return false      // extras of another app's classes
        try { intent.removeExtra(CONVERSATION) } catch (e: RuntimeException) { report(e) }
        return handleNotification(mapOf(CONVERSATION to id), from)
    }

    /**
     * For the `data` of a message the user opened. True when it is about the chat; that conversation is opened then, or as soon as the
     * phone is unlocked for the first time since it started.
     */
    @JvmStatic
    public fun handleNotification(data: Map<String, String>, from: Context): Boolean {
        val id = conversation(data) ?: return false
        answer("handleNotification") { r ->
            if (orNull(from) == null) { Log.w(TAG, "handleNotification: the context is missing"); return@answer false }
            val e = r.engine()
            // Not `r`: it can be another one by then.
            if (e == null) r.whenReady { if (it.open(null, id)) runtime?.show(from) }
            e?.open(null, id) == true && r.show(from)
        }
        return true
    }

    /** Whether a message that just arrived need not be shown, because the user is reading that conversation. From any thread. */
    @JvmStatic
    public fun isShowing(data: Map<String, String>): Boolean {
        val id = conversation(data) ?: return false
        return runtime?.activity?.let { it.visible && !it.isFinishing && it.seeing == id } == true
    }

    // ---- inside --------------------------------------------------------------------------------------------------------------

    private fun conversation(data: Map<String, String>): String? {
        if (orNull(data) == null) { Log.w(TAG, "The data of the notification is missing"); return null }
        // A map from Java can have anything in it.
        return try { data[CONVERSATION]?.takeIf { it.length in 1..128 && it.all { c -> c.isLetterOrDigit() || c == '-' } } } catch (e: RuntimeException) { report(e); null }
    }

    private fun <T : Any> listen(all: CopyOnWriteArraySet<T>, listener: T): Closeable {
        if (orNull(listener) == null) { Log.w(TAG, "The listener is missing"); return Closeable {} }
        all.add(listener)
        return Closeable { all.remove(listener) }
    }

    /** For the chat's activity when Android brought it back in a new process, before the app started the SDK. */
    internal fun restore(context: Context, settings: Settings): Runtime? {
        if (runtime == null && settings.problem() == null) runtime = Runtime(context.applicationContext, settings, ::tellUnread, ::tellAvailable).also { it.start() }
        return runtime
    }

    internal fun report(e: Throwable) {
        // Not its message: that can have a piece of what somebody wrote.
        Log.w(TAG, "${e.javaClass.name}\n${e.stackTrace.take(12).joinToString("\n") { "    at $it" }}")
    }

    private fun tellUnread(n: Int) {
        if (n == unread) return
        unread = n
        for (l in unreadListeners) guarded { l.onUnreadChange(n) }
    }

    private fun tellAvailable(on: Boolean) {
        if (on == isAvailable) return
        isAvailable = on
        for (l in availableListeners) guarded { l.onAvailableChange(on) }
    }

    private inline fun guarded(block: () -> Unit) { try { block() } catch (e: Exception) { report(e) } }

    private fun onMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) guarded(block) else main.post { guarded(block) }
    }

    private fun whenReady(what: String, block: (Engine) -> Unit) = onMain {
        val r = runtime
        if (r == null) Log.w(TAG, "$what: call start() first") else r.whenReady(block)
    }

    private fun answer(what: String, block: (Runtime) -> Boolean): Boolean {
        val r = runtime
        if (r == null || Looper.myLooper() != Looper.getMainLooper()) {
            Log.w(TAG, if (r == null) "$what: call start() first" else "$what: call it on the main thread")
            return false
        }
        return try { block(r) } catch (e: Exception) { report(e); false }
    }
}
