package dev.ziplogger.chat.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import dev.ziplogger.chat.R
import dev.ziplogger.chat.Runtime
import dev.ziplogger.chat.Settings
import dev.ziplogger.chat.ZipLoggerChat
import dev.ziplogger.chat.engine.ChatView
import dev.ziplogger.chat.engine.Engine
import dev.ziplogger.chat.engine.Links
import dev.ziplogger.chat.engine.Look
import dev.ziplogger.chat.engine.Message

/** The screen of the chat: the window, the bars around it and the way out. What is in it is a [Panel]. */
internal class ChatActivity : Activity(), ChatView, Host {
    private var runtime: Runtime? = null
    private var engine: Engine? = null
    private var panel: Panel? = null
    private lateinit var frame: FrameLayout
    private lateinit var look: Look
    private var web = false
    private var edges = intArrayOf(0, 0, 0, 0)
    private var back: Any? = null                 // the OnBackInvokedCallback, on Android 13 and later

    @Volatile override var visible = false
        private set
    override val seeing: String? get() = panel?.seeing

    override fun onCreate(state: Bundle?) {
        val r = state?.let(Settings::of)?.let { ZipLoggerChat.restore(this, it) } ?: ZipLoggerChat.runtime
        val e = r?.engine()
        look = Look.of(e?.theme, resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES)
        setTheme(if (look.dark) R.style.ZipLoggerChat_Dark else R.style.ZipLoggerChat_Light)
        super.onCreate(state)
        if (r == null || e == null || !e.available) { finish(); return }
        runtime = r
        engine = e
        r.activity?.finish()
        r.activity = this
        web = state?.getBoolean(WEB) ?: r.wantsWeb(e)
        frame = FrameLayout(this)
        window.setBackgroundDrawable(ColorDrawable(look.background))
        bars()
        setContentView(frame)
        make(state)
        e.view = this
    }

    private fun make(state: Bundle?) {
        val r = runtime ?: return
        val e = engine ?: return
        val made = if (!web) null else try {
            WebPanel(this, e, r.labels, look, this, state) { why -> toNative(why) }
        } catch (x: Exception) { nativeInstead("There is no web view: ${x.javaClass.simpleName}"); null } catch (x: LinkageError) { nativeInstead("There is no web view: ${x.javaClass.simpleName}"); null }
        val p = made ?: NativePanel(this, e, r.labels, look, Runtime.network, this, state)
        panel = p
        frame.removeAllViews()
        frame.addView(p.view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        p.insets(edges[0], edges[1], edges[2], edges[3])
        moved()
    }

    private fun nativeInstead(why: String) { Log.w(ZipLoggerChat.TAG, "$why. The native look is shown instead."); web = false }

    private fun toNative(why: String) {
        if (isFinishing || isDestroyed) return
        nativeInstead(why)
        val place = Bundle().also { panel?.save(it) }
        panel?.destroy()
        make(place)
        engine?.looked()
    }

    // ---- the window ----------------------------------------------------------------------------------------------------------

    @Suppress("DEPRECATION")
    private fun bars() {
        val w = window
        val header = Style.isLight(look.accent)
        val page = Style.isLight(look.background)
        w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        if (Build.VERSION.SDK_INT < 30) {
            // The system keeps its bars and the keyboard clear by itself.
            w.statusBarColor = look.accent
            if (Build.VERSION.SDK_INT >= 26) w.navigationBarColor = look.background
            var flags = 0
            if (header) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
            if (page && Build.VERSION.SDK_INT >= 26) flags = flags or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            w.decorView.systemUiVisibility = flags
            return
        }
        // From Android 15 on this is so for every app: the screen goes to all edges, and keeping clear of the bars is up to us.
        w.setDecorFitsSystemWindows(false)
        w.statusBarColor = Color.TRANSPARENT
        w.navigationBarColor = Color.TRANSPARENT
        w.isNavigationBarContrastEnforced = false
        w.attributes = w.attributes.apply { layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS }
        val (s, n) = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS to WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        frame.post { w.insetsController?.setSystemBarsAppearance((if (header) s else 0) or (if (page) n else 0), s or n) }
        frame.setOnApplyWindowInsetsListener { _, insets ->
            val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
            edges = intArrayOf(i.left, i.top, i.right, i.bottom)
            panel?.insets(i.left, i.top, i.right, i.bottom)
            WindowInsets.CONSUMED
        }
    }

    // ---- what the engine says ------------------------------------------------------------------------------------------------

    override fun changed() { panel?.changed(); moved() }
    override fun opened() { panel?.opened(); moved() }

    @Suppress("DEPRECATION")      // since Android 16; a live region would read whole messages again when lines are used for others
    override fun arrived(answers: List<Message>) {
        if (web) return       // the page has its own way
        val team = engine?.chat?.optString("teamName")?.ifEmpty { null } ?: runtime?.labels?.get("team")
        // In one: the next announcement would cut off the one before.
        frame.announceForAccessibility(answers.joinToString("\n") { "${it.name?.ifEmpty { null } ?: team}: ${it.text}" })
    }

    override fun close() { finish() }

    // ---- what the panel asks -------------------------------------------------------------------------------------------------

    override fun link(url: String) {
        val address = Links.safe(url) ?: return
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(address)).addCategory(Intent.CATEGORY_BROWSABLE)) } catch (_: ActivityNotFoundException) { Log.w(ZipLoggerChat.TAG, "No app opens web addresses") } catch (e: SecurityException) { ZipLoggerChat.report(e) }
    }

    override fun closePressed() { finish() }

    override fun moved() {
        if (Build.VERSION.SDK_INT < 33) return
        val wanted = panel?.canGoBack == true
        // Only while there is somewhere to go back to: otherwise the system shows where its own back leads.
        if (wanted && back == null) back = OnBackInvokedCallback { panel?.goBack() }.also { onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it) }
        else if (!wanted) dropBack()
    }

    private fun dropBack() {
        if (Build.VERSION.SDK_INT < 33) return
        (back as? OnBackInvokedCallback)?.let { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
        back = null
    }

    @Deprecated("Asked for by Android before 13, and by apps that have not switched to the new way")
    override fun onBackPressed() {
        val p = panel
        @Suppress("DEPRECATION") if (p?.canGoBack == true) p.goBack() else super.onBackPressed()
    }

    // ---- Android's ends of it ------------------------------------------------------------------------------------------------

    override fun onStart() { super.onStart(); visible = true; panel?.changed(); engine?.looked() }
    override fun onStop() { visible = false; super.onStop() }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        runtime?.settings?.save(out)
        out.putBoolean(WEB, web)
        panel?.save(out)
    }

    override fun onDestroy() {
        dropBack()
        panel?.destroy()
        panel = null
        engine?.let { if (it.view === this) it.view = null }
        runtime?.let { if (it.activity === this) it.activity = null }
        super.onDestroy()
    }

    private companion object { const val WEB = "ziploggerWeb" }
}
