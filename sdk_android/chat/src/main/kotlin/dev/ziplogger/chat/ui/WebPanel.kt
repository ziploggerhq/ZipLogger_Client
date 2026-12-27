package dev.ziplogger.chat.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import dev.ziplogger.chat.ZipLoggerChat
import dev.ziplogger.chat.engine.Engine
import dev.ziplogger.chat.engine.Labels
import dev.ziplogger.chat.engine.Look
import dev.ziplogger.chat.engine.asLiteral
import dev.ziplogger.chat.engine.text
import dev.ziplogger.chat.engine.with
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayInputStream

/**
 * The browser SDK's panel in a web view. The page is one file of this SDK. It has no network except pictures, and gets no key, no
 * secret and no user id; what it says is taken for no more than a wish of whoever sits before it.
 */
@SuppressLint("ViewConstructor", "SetJavaScriptEnabled")
internal class WebPanel(private val activity: Activity, private val engine: Engine, private val labels: Labels, private val look: Look, private val host: Host, state: Bundle?, private val broken: (String) -> Unit) : Panel {
    private val main = Handler(Looper.getMainLooper())
    private val s = Style(activity, look)
    private val web = WebView(activity)           // throws where there is no web view
    private val zoom = (activity.resources.configuration.fontScale * 100).toInt()
    private var top = 0
    override val view: FrameLayout = object : FrameLayout(activity) { override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) { super.onSizeChanged(w, h, oldw, oldh); paint() } }.apply { addView(web) }
    private var ready = false
    private var gone = false
    private var told = ""
    private var fromList = state?.getBoolean(Place.FROM_LIST) ?: false
    /** Whether the list is on the screen. Null until the page has said so, when there is no place from before. */
    private var listed = Place.listing(state)

    override var seeing: String? = if (listed == true) null else engine.current()
        private set
    override val canGoBack get() = fromList && listed != true && engine.list().isNotEmpty()

    init {
        check(version() >= OLDEST) { "The web view is too old" }
        web.setBackgroundColor(look.background)
        web.overScrollMode = View.OVER_SCROLL_NEVER
        web.isHorizontalScrollBarEnabled = false
        web.isVerticalScrollBarEnabled = false
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION") run { allowFileAccessFromFileURLs = false; allowUniversalAccessFromFileURLs = false }
            setGeolocationEnabled(false)
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setSupportZoom(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            textZoom = zoom
        }
        // Only of this web view: whether the app's others take cookies is not ours to say.
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
        web.addJavascriptInterface(Bridge(), "ZipLoggerNative")
        web.webViewClient = Client()
        web.webChromeClient = object : WebChromeClient() {
            // Every other question a page can ask (windows, files, camera, location) is answered with no by not answering it.
            override fun onConsoleMessage(m: ConsoleMessage): Boolean { if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.w(ZipLoggerChat.TAG, "chat.html:${m.lineNumber()}"); return true }
        }
        web.setDownloadListener { _, _, _, _, _ -> }
        web.loadDataWithBaseURL(PAGE, activity.assets.open("ziplogger/chat.html").use { String(it.readBytes()) }, "text/html", "utf-8", null)
        // A page that never says it is there helps nobody.
        main.postDelayed({ if (!ready) fail("The page did not start") }, 10_000)
    }

    /** On Android 7 from its user agent: androidx.webkit would say it too, but is a dependency. */
    @SuppressLint("WebViewApiAvailability")
    private fun version(): Int {
        val name = if (Build.VERSION.SDK_INT >= 26) WebView.getCurrentWebViewPackage()?.versionName else null
        val text = name ?: Regex("Chrome/([\\d.]+)").find(web.settings.userAgentString ?: "")?.groupValues?.get(1)
        return text?.substringBefore('.')?.toIntOrNull() ?: 0
    }

    private fun fail(why: String) { if (!gone) broken(why) }

    // ---- to the page ---------------------------------------------------------------------------------------------------------

    override fun changed() {
        if (!ready || gone) return
        val chat = engine.chat ?: return
        val list = JSONArray().also { a -> for (c in engine.list()) a.put(c.json()) }
        val messages = JSONArray().also { a -> for (m in engine.messages()) a.put(m.json()) }
        val config = activity.resources.configuration
        // Light or dark is decided here, so that the page and the bars around it are the same.
        val theme = JSONObject((engine.theme ?: JSONObject()).toString()).put("theme", if (look.dark) "dark" else "light")
        val state = JSONObject().put("theme", theme).put("chat", chat).put("labels", labels.json()).put("dir", if (config.layoutDirection == View.LAYOUT_DIRECTION_RTL) "rtl" else "ltr")
            .put("language", config.locales[0]?.toLanguageTag() ?: "").put("current", engine.current() ?: JSONObject.NULL).put("list", list).put("messages", messages)
            .put("more", engine.more()).put("wantsEmail", engine.wantsEmail()).put("draftVersion", engine.draftVersion).put("openVersion", engine.openVersion)
        val text = state.toString()
        if (text == told) return
        // Where the user was is only for the beginning. After that the page knows it better.
        if (told.isEmpty()) state.with("listing", listed)
        told = text
        paint()
        // The draft is only read when its version is another one. Every letter of it is no reason to draw.
        web.evaluateJavascript("ZipLoggerChatView.state(${state.put("draft", engine.draft()).asLiteral()})", null)
    }

    override fun opened() {
        if (listed == true) fromList = true
        // A page that was told nothing yet begins with what was opened; any other sees it by openVersion.
        if (told.isEmpty()) listed = false
        changed()
    }

    override fun goBack() { if (ready && !gone) web.evaluateJavascript("ZipLoggerChatView.back()", null) }

    override fun insets(left: Int, top: Int, right: Int, bottom: Int) {
        this.top = top
        view.setPadding(left, top, right, bottom)
        paint()
    }

    /**
     * What is around the page's own header goes on in its colours, so this has to say the same as bridge.js and chat.js: two lines of
     * text, or 48, and 10 above and below; 2 where the page is no higher than 240; and no header up to 160.
     */
    private fun paint() {
        val high = view.height - view.paddingTop - view.paddingBottom
        val lines = 16 * 1.3f + if (listed == true || engine.chat?.text("replyTime").isNullOrEmpty()) 0f else 13 * 1.4f
        val header = maxOf(48f, lines * zoom / 100) + if (view.height > 0 && high <= s.dp(240)) 4 else 20
        view.background = HeaderDrawable(look, top, if (view.height > 0 && high <= s.dp(160)) top else top + s.dp(header))
    }

    override fun save(to: Bundle) {
        listed?.let { to.putBoolean(Place.LISTING, it) }
        to.putBoolean(Place.FROM_LIST, fromList)
    }

    override fun destroy() {
        gone = true
        main.removeCallbacksAndMessages(null)
        view.removeView(web)
        web.removeJavascriptInterface("ZipLoggerNative")
        web.destroy()
    }

    // ---- from the page -------------------------------------------------------------------------------------------------------

    private inner class Bridge {
        /** On a thread of the web view. */
        @JavascriptInterface
        fun post(json: String?) {
            if (json == null || json.length > 40_000) return
            main.post { if (!gone) try { take(JSONObject(json)) } catch (_: JSONException) { Log.w(ZipLoggerChat.TAG, "The page said something that is not JSON") } catch (e: Exception) { ZipLoggerChat.report(e) } }
        }
    }

    private fun take(m: JSONObject) {
        val id = m.text("id")?.takeIf { it.length <= 128 }
        when (m.text("type")) {
            // Not before the empty page is drawn: what comes while a web view still gets to know a page is often missing for screen readers.
            "ready" -> web.postVisualStateCallback(0, object : WebView.VisualStateCallback() { override fun onComplete(request: Long) { if (!gone) { ready = true; changed() } } })
            "open" -> if (id != null) { fromList = true; engine.show(id); changed(); host.moved() }
            "begin" -> { fromList = true; engine.begin(); changed(); host.moved() }
            "send" -> m.text("text")?.takeIf { it.length <= Engine.MAX_TEXT }?.let { engine.send(it, m.text("email")); host.moved() }
            "again" -> if (id != null) engine.again(id)
            "older" -> engine.older { changed() }
            "draft" -> m.text("text")?.takeIf { it.length <= Engine.MAX_TEXT }?.let(engine::keepDraft)
            "seeing" -> {
                listed = m.opt("id") == false
                paint()
                val now = id?.takeIf { it == engine.current() }
                if (now != seeing) { seeing = now; engine.looked() }
                host.moved()
            }
            "link" -> m.text("url")?.let(host::link)
            "close" -> host.closePressed()
        }
    }

    private inner class Client : WebViewClient() {
        /** Nothing is ever loaded in here but the page itself. Links come as a message and open outside. */
        override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) = true
        @Deprecated("Asked for by Android 6") override fun shouldOverrideUrlLoading(v: WebView, url: String) = true

        override fun onPageStarted(v: WebView, url: String?, icon: Bitmap?) {
            if (url != PAGE && url != "about:blank") { v.stopLoading(); fail("The page tried to go somewhere else") }
        }

        override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? {
            // Pictures over https; the page's own policy refuses everything else before it gets here.
            if (allowed(r.url, r.method, r.isForMainFrame)) return null
            return WebResourceResponse("text/plain", "utf-8", 403, "Refused", emptyMap(), ByteArrayInputStream(ByteArray(0)))
        }

        override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail?): Boolean { main.post { fail("The web view stopped") }; return true }
    }

    internal companion object {
        /** A name that cannot exist: the page is nobody's site, and shares nothing with one. */
        const val PAGE = "https://chat.ziplogger.invalid/"
        /** What chat.html is written for. */
        const val OLDEST = 90
        /** The page itself arrives as a `data:` address, once. */
        fun allowed(url: Uri, method: String, isPage: Boolean) = if (isPage) url.scheme == "data" else url.scheme == "https" && method == "GET"
    }
}
