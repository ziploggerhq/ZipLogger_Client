package dev.ziplogger.chat

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.UserManager
import android.util.Log
import dev.ziplogger.chat.engine.Engine
import dev.ziplogger.chat.engine.Labels
import dev.ziplogger.chat.engine.Scheduler
import dev.ziplogger.chat.engine.Setup
import dev.ziplogger.chat.engine.Shelves
import dev.ziplogger.chat.platform.FilePlace
import dev.ziplogger.chat.platform.Foreground
import dev.ziplogger.chat.platform.Http
import dev.ziplogger.chat.platform.Kept
import dev.ziplogger.chat.platform.Seal
import dev.ziplogger.chat.platform.StoreKeys
import dev.ziplogger.chat.ui.ChatActivity
import java.io.File
import java.net.URI
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** What the app gave to `start`, as it was then. */
internal data class Settings(val apiKey: String, val endpoint: String, val look: ZipLoggerChatLook, val labels: Map<String, String>, val appVersion: String?) {
    fun problem(): String? {
        if (apiKey.isEmpty() || apiKey.any { it <= ' ' || it > '~' }) return "the API key is missing"
        val u = try { URI(endpoint) } catch (_: Exception) { null }
        val local = u?.host in LOCAL
        if (u?.host == null || u.rawQuery != null || u.rawFragment != null || u.rawUserInfo != null || !(u.scheme == "https" || (u.scheme == "http" && local))) return "the endpoint has to be an https address"
        return null
    }

    fun save(to: Bundle) {
        to.putStringArray(KEY, arrayOf(apiKey, endpoint, look.name, appVersion))
        to.putStringArray(KEY + "Labels", labels.flatMap { listOf(it.key, it.value) }.toTypedArray())
    }

    companion object {
        private val LOCAL = setOf("localhost", "127.0.0.1", "10.0.2.2")
        private const val KEY = "ziplogger"

        fun of(context: Context, apiKey: String, o: ZipLoggerChatOptions) = Settings(apiKey.trim(), o.endpoint.trim().trimEnd('/').let { it.replaceBefore("://", it.substringBefore("://").lowercase(Locale.ROOT)) }, o.look, HashMap(o.labels),
            (o.appVersion ?: try { context.packageManager.getPackageInfo(context.packageName, 0).versionName } catch (_: Exception) { null })?.take(100))

        fun of(state: Bundle): Settings? {
            val a = state.getStringArray(KEY)?.takeIf { it.size == 4 } ?: return null
            val l = state.getStringArray(KEY + "Labels") ?: emptyArray()
            return Settings(a[0] ?: return null, a[1] ?: return null, ZipLoggerChatLook.valueOf(a[2] ?: return null), (0 until l.size / 2).associate { l[2 * it] to l[2 * it + 1] }, a[3])
        }
    }
}

/** One `start`: the engine, and the parts of Android it stands on. */
internal class Runtime(private val context: Context, val settings: Settings, private val unread: (Int) -> Unit, private val available: (Boolean) -> Unit, waiting: List<(Engine) -> Unit> = emptyList()) {
    val labels = Labels(settings.labels)
    /** The chat, while it is there. */
    @Volatile var activity: ChatActivity? = null

    private val handler = Handler(Looper.getMainLooper())
    private val scheduler = object : Scheduler {
        override fun later(ms: Long, task: () -> Unit): () -> Unit {
            val r = Runnable { if (!stopped) try { task() } catch (e: Exception) { ZipLoggerChat.report(e) } }
            handler.postDelayed(r, ms)
            return { handler.removeCallbacks(r) }
        }
    }
    private val foreground = Foreground(context as? Application ?: context.applicationContext as Application, scheduler) { engine?.foreground(it) }
    private val shelves: List<Kept>
    /** Null while the phone is locked. */
    private var loaded: Future<*>? = null
    private var unlock: BroadcastReceiver? = null
    private var engine: Engine? = null
    private val waiting = ArrayList(waiting)
    private var stopped = false
    @Volatile private var toldUnreachable = false

    init {
        // One folder for each ZipLogger: a test server never gets the secrets of the real one. Not in backups.
        val name = Engine.short(settings.endpoint)
        val folder by lazy { File(context.noBackupFilesDir, "ziplogger-chat/$name").also { it.mkdirs() } }
        // And its own key, so that a new one for this folder does not make the secrets of the others unreadable.
        val seal = Seal(StoreKeys("dev.ziplogger.chat.$name"))
        shelves = listOf("state", "answer", "chat", "secrets").map { file -> Kept(FilePlace { File(folder, file) }, seal.takeIf { file == "secrets" }, disk, scheduler, ZipLoggerChat::report) }
    }

    @SuppressLint("UnspecifiedRegisterReceiverFlag")      // only Android itself can send this one
    fun start() {
        foreground.start()
        if (!unlocked()) {
            val r = object : BroadcastReceiver() { override fun onReceive(c: Context, i: Intent) { try { load() } catch (e: Exception) { ZipLoggerChat.report(e) } } }
            // An app can have too many of them. Then engine() still finds out when it is asked for.
            try { context.registerReceiver(r, IntentFilter(Intent.ACTION_USER_UNLOCKED)); unlock = r } catch (e: Exception) { ZipLoggerChat.report(e) }
        }
        // Asked again after that: it can have happened in between.
        if (unlocked()) load()
    }

    /** Before the first unlock after a restart the files are not there, which looks as if nothing was ever stored. An app with an alarm or calls runs then too. */
    private fun unlocked() = try { context.getSystemService(UserManager::class.java)?.isUserUnlocked != false } catch (e: Exception) { ZipLoggerChat.report(e); true }

    private fun load() {
        forgetUnlock()
        if (stopped || loaded != null) return
        // Behind the writes of the runtime before this one.
        loaded = disk.submit { for (s in shelves) try { s.load() } catch (e: Exception) { ZipLoggerChat.report(e) } }
        disk.execute { handler.post { if (!stopped) try { engine() } catch (e: Exception) { ZipLoggerChat.report(e) } } }
    }

    private fun forgetUnlock() { unlock?.let { unlock = null; context.unregisterReceiver(it) } }

    /** Answers what still waits for an engine: that is for the runtime after this one. */
    fun stop(): List<(Engine) -> Unit> {
        engine?.stop()
        stopped = true
        for (s in shelves) s.finish()
        foreground.stop()
        forgetUnlock()
        activity?.finish()
        return waiting
    }

    /** Now, or when there is an engine. Never throws. */
    fun whenReady(block: (Engine) -> Unit) {
        val e = engine
        if (e == null) waiting.add(block) else try { block(e) } catch (x: Exception) { ZipLoggerChat.report(x) }
    }

    /** The engine now; null while the phone was not unlocked since it started. Asked for right after `start`, it waits for the few files, as SharedPreferences does. */
    fun engine(): Engine? {
        engine?.let { return it }
        // Android tells of the unlocking when it comes to it, and the user can be faster.
        if (loaded == null && unlocked()) load()
        val files = loaded ?: return null
        files.get()
        val (state, answer, chat, secrets) = shelves
        val http = Http(settings.endpoint, settings.apiKey, network, scheduler, agent = agent()) { e -> if (!toldUnreachable) { toldUnreachable = true; Log.w(ZipLoggerChat.TAG, "ZipLogger cannot be reached (${e.javaClass.simpleName})" + if (e.message?.contains("CLEARTEXT", true) == true) ": this app does not allow http to that address" else "") } }
        val e = Engine(
            Setup(settings.apiKey, settings.endpoint, settings.appVersion), Shelves(state, answer, chat, secrets), http, scheduler,
            { UUID.randomUUID().toString() }, System::currentTimeMillis, { locale().toLanguageTag() }, { TimeZone.getDefault().id },
            { Log.w(ZipLoggerChat.TAG, it) }, ZipLoggerChat::report, unread, available,
        )
        engine = e
        e.start(foreground.now)
        unread(e.unread)
        available(e.available)
        for (block in waiting) try { block(e) } catch (x: Exception) { ZipLoggerChat.report(x) }
        waiting.clear()
        return e
    }

    fun wantsWeb(e: Engine) = settings.look == ZipLoggerChatLook.WEB || (settings.look == ZipLoggerChatLook.AUTO && e.wantsWeb)

    fun show(from: Context): Boolean {
        if (activity != null && from === activity) return true
        val i = Intent(from, ChatActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (from !is Activity) i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        from.startActivity(i)
        return true
    }

    /** What Android says of itself. Browsers say "Mobile" on a phone and nothing on a tablet, and by that the team sees which one it is. */
    private fun agent() = System.getProperty("http.agent")?.filter { it in ' '..'~' }?.let { if (context.resources.configuration.smallestScreenWidthDp < 600) "$it Mobile" else it }

    private fun locale() = context.resources.configuration.locales.let { if (it.isEmpty) Locale.getDefault() else it[0] }

    companion object {
        private val threads = ThreadFactory { r -> Thread(r, "ziplogger-chat").apply { isDaemon = true; priority = Thread.NORM_PRIORITY - 1 } }
        private val disk = Executors.newSingleThreadExecutor(threads)
        val network = ThreadPoolExecutor(3, 3, 15, TimeUnit.SECONDS, LinkedBlockingQueue(), threads).apply { allowCoreThreadTimeOut(true) }
    }
}
