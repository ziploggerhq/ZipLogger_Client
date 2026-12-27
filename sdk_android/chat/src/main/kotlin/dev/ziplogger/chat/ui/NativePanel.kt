package dev.ziplogger.chat.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.Typeface
import android.graphics.Paint
import android.graphics.drawable.BitmapDrawable
import android.graphics.text.LineBreaker
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.Layout
import android.text.Selection
import android.text.Spannable
import android.text.SpannableString
import android.text.Spanned
import android.text.TextUtils
import android.text.TextWatcher
import android.text.method.LinkMovementMethod
import android.text.style.ClickableSpan
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.AbsListView
import android.widget.BaseAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.TextView
import dev.ziplogger.chat.R
import dev.ziplogger.chat.engine.Conversation
import dev.ziplogger.chat.engine.Email
import dev.ziplogger.chat.engine.Engine
import dev.ziplogger.chat.engine.Labels
import dev.ziplogger.chat.engine.Links
import dev.ziplogger.chat.engine.Look
import dev.ziplogger.chat.engine.text
import java.util.Locale
import java.util.concurrent.Executor
import kotlin.math.ceil

/** The chat with Android's own controls. */
@SuppressLint("ViewConstructor", "SetTextI18n")
internal class NativePanel(private val activity: Activity, private val engine: Engine, private val labels: Labels, look: Look, private val network: Executor, private val host: Host, state: Bundle?) : Panel {
    private val s = Style(activity, look)
    private val look get() = s.look
    private val clock = Clock(activity, activity.resources.configuration.locales[0] ?: Locale.getDefault())
    private var listing = Place.listing(state) ?: (engine.current() == null && engine.list().isNotEmpty())
    /** Went from the list into a conversation: the back button goes there again. */
    private var fromList = state?.getBoolean(Place.FROM_LIST) ?: false
    private var shown: String? = null            // the conversation that is drawn; "" for a new one
    private var draftVersion = engine.draftVersion
    private var filling = false

    // ---- the header ----------------------------------------------------------------------------------------------------------

    private val back = icon(R.id.ziplogger_back, Icon.back(look.onAccent, s.dp(24)), labels["conversations"]) { toList() }
    private val face = TextView(activity).apply {
        gravity = Gravity.CENTER
        setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, 17f)        // it has to fit in the circle
        typeface = Typeface.DEFAULT_BOLD
        setTextColor(look.onAccent)
        background = s.box(Style.alpha(look.onAccent, 0.22f), s.dp(20).toFloat())
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        includeFontPadding = false
    }
    private val title = text(16f, look.onAccent).apply { id = R.id.ziplogger_title; typeface = Typeface.DEFAULT_BOLD; oneLine(); if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true }
    private val sub = text(13f, look.onAccent).apply { oneLine() }
    private val bar = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = s.dp(68)
        addView(back, LinearLayout.LayoutParams(s.dp(48), s.dp(48)))
        addView(face, LinearLayout.LayoutParams(s.dp(40), s.dp(40)))
        addView(LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; addView(title); addView(sub) }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginStart = s.dp(12) })
        addView(icon(R.id.ziplogger_close, Icon.close(look.onAccent, s.dp(22)), labels["close"]) { host.closePressed() }, LinearLayout.LayoutParams(s.dp(48), s.dp(48)).apply { marginStart = s.dp(4) })
    }
    /** Without the bar it is only the colour under the status bar. */
    private val header = FrameLayout(activity).apply { addView(bar, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)) }

    // ---- the thread ----------------------------------------------------------------------------------------------------------

    private var rows = listOf<Row>()
    private val numbers = HashMap<String, Long>()
    private var loadingOlder = false
    private val thread = object : ListView(activity) {
        override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
            val end = atEnd
            super.onSizeChanged(w, h, oldw, oldh)
            // Bubbles are as wide as the list allows. Before the place is set: a list that is told of changes goes back to where it was.
            if (w != oldw && oldw != 0) post { lines.notifyDataSetChanged() }
            // The keyboard makes it smaller: the last message stays above the box.
            if (end && (h != oldh || w != oldw)) post { toEnd() }
        }
    }
    private var atEnd = true
    private val lines = object : BaseAdapter() {
        override fun getCount() = rows.size
        override fun getItem(i: Int) = rows[i]
        override fun getItemId(i: Int) = numbers.getOrPut(rows[i].key) { numbers.size.toLong() }
        override fun hasStableIds() = true
        override fun getViewTypeCount() = Kind.entries.size
        override fun getItemViewType(i: Int) = rows[i].kind.ordinal
        override fun areAllItemsEnabled() = false
        override fun isEnabled(i: Int) = false
        override fun getView(i: Int, old: View?, parent: ViewGroup): View = (old ?: make(rows[i].kind)).also { fill(it, rows[i], parent.width - parent.paddingLeft - parent.paddingRight) }
    }

    // ---- writing -------------------------------------------------------------------------------------------------------------

    private val error = text(13f, s.error).apply { id = R.id.ziplogger_error; visibility = View.GONE; setPadding(0, 0, 0, s.dp(6)); accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
    private val address = field(R.id.ziplogger_email).apply {
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS
        hint = "name@example.com"
        filters = arrayOf(InputFilter.LengthFilter(320))
        setSingleLine()
        if (Build.VERSION.SDK_INT >= 26) setAutofillHints(View.AUTOFILL_HINT_EMAIL_ADDRESS)
        setText(state?.getString(EMAIL))
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(t: CharSequence, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(t: CharSequence, a: Int, b: Int, c: Int) {}
            // It is being corrected. With large text above a keyboard there is only room for one of the two.
            override fun afterTextChanged(t: Editable) { this@NativePanel.error.show(false) }
        })
    }
    private val mail = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, 0, s.dp(8))
        addView(text(13f, look.text).apply { text = labels["chatEmail"]; labelFor = R.id.ziplogger_email; setPadding(0, 0, 0, s.dp(4)) })
        addView(address, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
    private val field = field(R.id.ziplogger_text).apply {
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
        hint = labels["writeMessage"]
        maxHeight = s.dp(140)
        filters = arrayOf(InputFilter.LengthFilter(Engine.MAX_TEXT))
        setText(engine.draft())
        setSelection(length())
        addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(t: CharSequence, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(t: CharSequence, a: Int, b: Int, c: Int) {}
            override fun afterTextChanged(t: Editable) { if (!filling) engine.keepDraft(t.toString()) }
        })
        // Enter sends on a real keyboard, as it does in a browser. On the screen it makes a line, as everywhere on a phone.
        setOnKeyListener { _, code, e ->
            val real = resources.configuration.keyboard != Configuration.KEYBOARD_NOKEYS && e.flags and KeyEvent.FLAG_SOFT_KEYBOARD == 0
            if (code == KeyEvent.KEYCODE_ENTER && real && !e.isShiftPressed) { if (e.action == KeyEvent.ACTION_DOWN && e.repeatCount == 0) send(); true } else false
        }
    }
    /** The email scrolls where there is not enough room for it. What is wrong with it does not: the cursor would take that off the screen. */
    private val asking = ScrollView(activity).apply { isFocusable = false; addView(mail, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)) }
    private val writing = LinearLayout(activity).apply {
        gravity = Gravity.BOTTOM
        addView(field, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        addView(icon(R.id.ziplogger_send, Icon.send(look.onAccent, s.dp(22)), labels["send"]) { send() }.apply {
            background = s.pressable(s.box(look.accent, s.dp(24).toFloat()), Style.alpha(look.onAccent, 0.3f), s.dp(24).toFloat())
        }, LinearLayout.LayoutParams(s.dp(48), s.dp(48)).apply { marginStart = s.dp(8) })
    }
    private val foot = object : LinearLayout(activity) {
        private var room = 0

        /** How high it may be, with what it keeps free for the keyboard. */
        fun fit(high: Int) { if (room != high) { room = high; forceLayout() } }

        override fun onMeasure(w: Int, h: Int) {
            // Above a keyboard in landscape there is hardly more than a line. The box gets that first, then the error, the email, and more lines.
            val wide = ViewGroup.getChildMeasureSpec(w, paddingLeft + paddingRight, MATCH_PARENT)
            val any = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
            asking.measure(wide, any)
            error.measure(wide, any)
            writing.measure(wide, any)
            val free = room - paddingTop - paddingBottom - (if (error.visibility == View.GONE) 0 else error.measuredHeight)
            val one = maxOf(s.dp(48), field.lineHeight + field.compoundPaddingTop + field.compoundPaddingBottom)
            val high = minOf(writing.measuredHeight, maxOf(one, free - minOf(asking.measuredHeight, s.dp(48))))
            writing.layoutParams.height = high
            asking.layoutParams.height = minOf(asking.measuredHeight, maxOf(0, free - high))
            super.onMeasure(w, h)
        }
    }.apply {
        orientation = LinearLayout.VERTICAL
        addView(asking, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addView(error, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addView(writing, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    // ---- the list of conversations -------------------------------------------------------------------------------------------

    private var conversations = listOf<Conversation>()
    private val chooser = ListView(activity)
    private val choices = object : BaseAdapter() {
        override fun getCount() = conversations.size
        override fun getItem(i: Int) = conversations[i]
        override fun getItemId(i: Int) = numbers.getOrPut("c" + conversations[i].id) { numbers.size.toLong() }
        override fun hasStableIds() = true
        override fun getView(i: Int, old: View?, parent: ViewGroup): View = (old as? Choice ?: Choice()).also { it.fill(conversations[i]) }
    }
    private val start = FrameLayout(activity).apply {
        addView(button(labels["newConversation"], true).apply { id = R.id.ziplogger_new; setOnClickListener { fromList = true; listing = false; engine.begin(); changed(); host.moved(); engine.looked(); field.requestFocus() } }, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private val line = View(activity).apply { setBackgroundColor(s.line) }
    private var under = 0            // what the keyboard or the system's bar takes at the bottom
    override val view: View = object : LinearLayout(activity) {
        override fun onMeasure(w: Int, h: Int) {
            // What comes after the thread gets from LinearLayout all the height it asks for, also when that ends below the screen.
            val high = View.MeasureSpec.getSize(h)
            bar.show(!foot.hasFocus() || high - header.paddingTop - under >= s.dp(240))
            header.measure(ViewGroup.getChildMeasureSpec(w, 0, MATCH_PARENT), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
            foot.fit(high - header.measuredHeight - line.layoutParams.height)
            super.onMeasure(w, h)
        }
    }.apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(look.background)
        // Takes the focus Android gives when a screen appears: the keyboard comes when somebody wants to write.
        isFocusableInTouchMode = true
        addView(header, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        for (l in listOf(thread, chooser)) {
            l.divider = null
            l.selector = NOTHING
            l.clipToPadding = false
            l.scrollBarStyle = View.SCROLLBARS_OUTSIDE_OVERLAY
            l.itemsCanFocus = true
            addView(l, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        addView(line, LinearLayout.LayoutParams(MATCH_PARENT, maxOf(1, s.dp(1))))
        addView(foot)
        addView(start)
    }

    init {
        thread.id = R.id.ziplogger_thread
        thread.contentDescription = labels["conversation"]
        thread.isSaveEnabled = false              // where it was is found by message, not by number
        thread.adapter = lines
        thread.setOnScrollListener(object : AbsListView.OnScrollListener {
            override fun onScrollStateChanged(v: AbsListView, state: Int) {}
            override fun onScroll(v: AbsListView, first: Int, n: Int, total: Int) {
                val last = v.getChildAt(v.childCount - 1)
                atEnd = last == null || (first + n >= total && last.bottom <= v.height - v.paddingBottom + s.dp(60))
            }
        })
        chooser.id = R.id.ziplogger_list
        chooser.adapter = choices
        insets(0, 0, 0, 0)
        changed()
    }

    override val seeing get() = if (listing) null else engine.current()
    override val canGoBack get() = !listing && fromList && engine.list().isNotEmpty()
    override fun goBack() = toList()

    override fun insets(left: Int, top: Int, right: Int, bottom: Int) {
        // Under the status bar and beside a notch there is colour, and nothing to read.
        header.background = HeaderDrawable(look, top)
        header.setPadding(0, top, 0, 0)
        val rtl = activity.resources.configuration.layoutDirection == View.LAYOUT_DIRECTION_RTL
        val (startSide, endSide) = if (rtl) right to left else left to right
        bar.setPaddingRelative(startSide, s.dp(10), endSide + s.dp(4), s.dp(10))
        under = bottom
        thread.setPadding(left + s.dp(16), s.dp(16), right + s.dp(16), s.dp(12))
        chooser.setPadding(left, 0, right, 0)
        foot.setPadding(left + s.dp(12), s.dp(10), right + s.dp(12), bottom + s.dp(12))
        start.setPadding(left + s.dp(16), s.dp(12), right + s.dp(16), bottom + s.dp(12))
    }

    override fun save(to: Bundle) {
        to.putBoolean(Place.LISTING, listing)
        to.putBoolean(Place.FROM_LIST, fromList)
        to.putString(EMAIL, address.text.toString())
    }

    override fun destroy() {}

    // ---- drawing -------------------------------------------------------------------------------------------------------------

    override fun changed() {
        val chat = engine.chat ?: return
        val some = engine.list().isNotEmpty()
        if (!some) listing = false
        val team = chat.text("teamName")?.ifEmpty { null }
        val name = chat.text("title")?.ifEmpty { null } ?: team ?: labels["chat"]
        title.put(if (listing) labels["conversations"] else name)
        sub.put(if (listing) "" else chat.text("replyTime") ?: "")
        sub.show(sub.text.isNotEmpty())
        back.show(!listing && some)
        (face.layoutParams as LinearLayout.LayoutParams).let { val m = if (back.visibility == View.VISIBLE) 0 else s.dp(14); if (it.marginStart != m) { it.marginStart = m; face.layoutParams = it } }          // set anew: start and end are looked up there
        picture(Links.picture(chat.text("avatarUrl")), team ?: name)
        for (v in listOf(thread, line, foot)) v.show(!listing)
        for (v in listOf(chooser, start)) v.show(listing)
        if (draftVersion != engine.draftVersion) {
            draftVersion = engine.draftVersion
            filling = true
            field.setText(engine.draft())
            field.setSelection(field.length())
            filling = false
        }
        if (listing) {
            if (conversations != engine.list()) { conversations = engine.list(); choices.notifyDataSetChanged() }
            return
        }
        mail.show(engine.wantsEmail())
        drawThread(rowsOf(engine.messages(), engine.more(), chat.text("greeting"), team, labels, clock))
    }

    override fun opened() {
        if (listing) { listing = false; fromList = true }
        changed()
        engine.looked()
    }

    private fun drawThread(next: List<Row>) {
        val key = engine.current() ?: ""
        val same = shown == key
        if (same && next == rows) return
        // The first message that is on the screen stays where it is when earlier ones come in above it. A message, and not the line
        // of its day: that goes up with the first message of the day.
        val here = next.mapTo(HashSet()) { it.key }
        val anchor = (0 until thread.childCount).firstOrNull { i -> rows.getOrNull(thread.firstVisiblePosition + i)?.let { it.id.isNotEmpty() && it.key in here } == true }
        val at = anchor?.let { rows[thread.firstVisiblePosition + it].key }
        val top = anchor?.let { thread.getChildAt(it).top } ?: 0
        val end = !same || atEnd
        rows = next
        shown = key
        lines.notifyDataSetChanged()
        if (end || at == null) toEnd() else thread.setSelectionFromTop(rows.indexOfFirst { it.key == at }, top - thread.paddingTop)
    }

    private fun toEnd() {
        if (rows.isEmpty()) return
        atEnd = true
        // Further up than it can go: the list then puts the end of the last line at its lower edge, also of one longer than the screen.
        thread.setSelectionFromTop(rows.size - 1, -100_000)
    }

    private var faceUrl: String? = null
    private var faceText = ""
    private fun picture(url: String?, name: String) {
        val letter = name.substring(0, name.offsetByCodePoints(0, minOf(1, name.length))).uppercase()
        if (url == faceUrl && letter == faceText) return
        faceUrl = url
        faceText = letter
        face.text = letter
        face.background = s.box(Style.alpha(look.onAccent, 0.22f), s.dp(20).toFloat())
        if (url != null) Avatar.load(url, s.dp(40), network) { b -> if (faceUrl == url) { face.text = ""; face.background = BitmapDrawable(activity.resources, b) } }
    }

    // ---- what the user does --------------------------------------------------------------------------------------------------

    private fun toList() {
        listing = true
        changed()
        host.moved()
        engine.looked()
        rest()
    }

    /** The keyboard goes away: whoever comes here wants to read first. */
    private fun rest() {
        view.requestFocus()
        (activity.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(view.windowToken, 0)
    }

    private fun choose(c: Conversation) {
        listing = false
        fromList = true
        engine.show(c.id)
        changed()
        host.moved()
        rest()
    }

    private fun send() {
        val value = field.text.toString().trim()
        if (value.isEmpty()) { field.requestFocus(); return }
        val email = address.text.toString().trim()
        val asked = engine.wantsEmail()
        if (asked && email.isNotEmpty() && !Email.ok(email)) {
            error.text = labels["invalid"]
            error.show(true)
            address.requestFocus()
            return
        }
        error.show(false)
        filling = true
        field.setText("")
        filling = false
        engine.send(value, if (asked) email else null)
        host.moved()
        toEnd()
        field.requestFocus()
    }

    // ---- lines of the thread -------------------------------------------------------------------------------------------------

    /** Every line is in a frame, because the space around it is not the list's to know. */
    @SuppressLint("InlinedApi")          // BREAK_STRATEGY_SIMPLE is a number, and the number is as old as Android 6
    private fun make(kind: Kind): View {
        val content: View
        val place = FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.START)
        place.bottomMargin = s.dp(4)
        when (kind) {
            Kind.OLDER -> { content = button("", false).apply { id = R.id.ziplogger_older }; place.gravity = Gravity.CENTER_HORIZONTAL; place.bottomMargin = s.dp(12) }
            Kind.DAY -> { content = text(12f, s.muted); place.gravity = Gravity.CENTER_HORIZONTAL; place.topMargin = s.dp(12); place.bottomMargin = s.dp(8) }
            Kind.BY -> { content = text(12f, s.muted); place.topMargin = s.dp(8); place.marginStart = s.dp(2); place.marginEnd = s.dp(2) }
            Kind.THEIRS, Kind.MINE -> {
                val mine = kind == Kind.MINE
                content = Bubble(activity).apply {
                    sp(15f)
                    setTextColor(if (mine) look.onAccent else look.text)
                    gravity = Gravity.START
                    setPadding(s.dp(13), s.dp(9), s.dp(13), s.dp(9))
                    setLineSpacing(0f, 1.15f)
                    background = s.box(if (mine) look.accent else s.bubble, s.bubbleRadius)
                    textDirection = View.TEXT_DIRECTION_FIRST_STRONG
                    breakStrategy = LineBreaker.BREAK_STRATEGY_SIMPLE
                    hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
                    setOnLongClickListener { v -> copy(v as TextView); true }
                }
                place.gravity = if (mine) Gravity.END else Gravity.START
            }
            Kind.FAILED -> {
                content = LinearLayout(activity).apply {
                    gravity = Gravity.CENTER_VERTICAL
                    addView(text(13f, s.error).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE })
                    addView(Button(activity, null, 0).apply {
                        id = R.id.ziplogger_retry
                        text = labels["retry"]
                        sp(13f)
                        setTextColor(look.text)
                        paintFlags = paintFlags or Paint.UNDERLINE_TEXT_FLAG
                        gravity = Gravity.CENTER
                        minimumWidth = s.dp(48)
                        minimumHeight = s.dp(48)
                        setPadding(s.dp(8), 0, s.dp(4), 0)
                        background = s.pressable(null, s.soft, s.buttonRadius)
                    })
                }
                place.gravity = Gravity.END
            }
        }
        return FrameLayout(activity).apply { addView(content, place) }
    }

    private fun fill(line: View, row: Row, width: Int) {
        val content = (line as FrameLayout).getChildAt(0)
        when (row.kind) {
            Kind.OLDER -> (content as Button).apply { put(row.text); dimOlder(this); setOnClickListener { older() } }
            Kind.DAY -> (content as TextView).put(row.text)
            Kind.BY -> (content as TextView).apply { put(row.text); (layoutParams as FrameLayout.LayoutParams).gravity = if (row.mine) Gravity.END else Gravity.START; requestLayout() }
            Kind.THEIRS, Kind.MINE -> (content as TextView).apply {
                val most = minOf(width * 84 / 100, s.dp(640))
                if (maxWidth != most) maxWidth = most
                if (tag != row.text) { tag = row.text; linked(this, row.text) }
                alpha = if (row.waiting) 0.6f else 1f
            }
            Kind.FAILED -> (content as LinearLayout).apply { (getChildAt(0) as TextView).put(row.text); getChildAt(1).setOnClickListener { engine.again(row.id) } }
        }
    }

    private fun older() {
        if (loadingOlder) return
        loadingOlder = true
        drawOlder()
        engine.older { loadingOlder = false; drawOlder() }
    }

    /** Only the button. Telling the whole list would undo the place that drawThread has just given it. */
    private fun drawOlder() {
        if (rows.firstOrNull()?.kind == Kind.OLDER && thread.firstVisiblePosition == 0) thread.getChildAt(0)?.let { v -> ((v as FrameLayout).getChildAt(0) as? Button)?.let(::dimOlder) }
    }

    private fun dimOlder(b: Button) { b.isEnabled = !loadingOlder; b.alpha = if (loadingOlder) 0.5f else 1f }

    private fun linked(v: TextView, value: String) {
        val parts = Links.inText(value)
        if (parts.none { it.href != null }) {
            v.movementMethod = null
            v.isClickable = false
            v.isFocusable = false
            v.isLongClickable = true         // taken away with the movement method of the text that was here before
            v.text = value
            return
        }
        val t = SpannableString(value)
        var at = 0
        for (p in parts) {
            // In the colour of the text, underlined.
            if (p.href != null) t.setSpan(object : ClickableSpan() {
                override fun onClick(widget: View) = host.link(p.href)
                override fun updateDrawState(paint: android.text.TextPaint) { paint.isUnderlineText = true }
            }, at, at + p.text.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            at += p.text.length
        }
        v.text = t
        v.movementMethod = LinkMovementMethod.getInstance()
        v.highlightColor = Style.alpha(look.text, 0.2f)
    }

    private fun copy(v: TextView) {
        // The system's own word, in the user's language.
        PopupMenu(activity, v).apply {
            menu.add(android.R.string.copy).setOnMenuItemClickListener {
                (activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(labels["conversation"], v.text.toString()))
                true
            }
        }.show()
    }

    /** As wide as its longest line. A TextView with more than one takes all it may have. */
    @SuppressLint("ClickableViewAccessibility")          // it takes a click away, and has none of its own
    private class Bubble(context: Context) : TextView(context) {
        private var held = false

        override fun performLongClick(): Boolean = super.performLongClick().also { held = it }

        override fun onTouchEvent(e: MotionEvent): Boolean {
            if (e.actionMasked == MotionEvent.ACTION_DOWN) held = false
            if (!held || e.actionMasked != MotionEvent.ACTION_UP) return super.onTouchEvent(e)
            // Held, to copy it. A link under the finger would open all the same when it is lifted.
            val none = MotionEvent.obtain(e)
            none.action = MotionEvent.ACTION_CANCEL
            super.onTouchEvent(none)
            none.recycle()
            (text as? Spannable)?.let(Selection::removeSelection)
            return true
        }

        override fun onMeasure(w: Int, h: Int) {
            super.onMeasure(w, h)
            val l = layout ?: return
            if (l.lineCount < 2) return
            val widest = (0 until l.lineCount).maxOf { l.getLineWidth(it) }
            val wanted = ceil(widest).toInt() + compoundPaddingLeft + compoundPaddingRight
            if (wanted < measuredWidth) super.onMeasure(View.MeasureSpec.makeMeasureSpec(wanted, View.MeasureSpec.EXACTLY), h)
        }
    }

    private inner class Choice : LinearLayout(activity) {
        private val preview = text(15f, look.text).apply { oneLine() }
        private val dot = View(activity).apply { background = s.box(look.accent, s.dp(5).toFloat()) }
        private val date = text(13f, s.muted)

        init {
            orientation = VERTICAL
            val row = LinearLayout(activity).apply {
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = s.dp(54)
                setPadding(s.dp(16), s.dp(12), s.dp(16), s.dp(12))
                addView(preview, LayoutParams(0, WRAP_CONTENT, 1f))
                addView(dot, LayoutParams(s.dp(9), s.dp(9)).apply { marginStart = s.dp(10) })
                addView(date, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = s.dp(10) })
            }
            addView(row, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(View(activity).apply { setBackgroundColor(s.line) }, LayoutParams(MATCH_PARENT, maxOf(1, s.dp(1))))
            background = s.pressable(null, s.soft, 0f)
            isFocusable = true
        }

        fun fill(c: Conversation) {
            val words = c.preview?.ifEmpty { null } ?: labels["conversation"]
            val day = clock.of(c.lastMessageAt)?.day ?: ""
            preview.put(words)
            preview.typeface = if (c.unread > 0) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
            dot.show(c.unread > 0)
            date.put(day)
            contentDescription = listOfNotNull(words, labels["unread"].takeIf { c.unread > 0 }, day.ifEmpty { null }).joinToString(", ")
            setOnClickListener { choose(c) }
        }

        override fun getAccessibilityClassName(): CharSequence = Button::class.java.name
    }

    // ---- small things --------------------------------------------------------------------------------------------------------

    private fun text(size: Float, color: Int) = TextView(activity).apply { sp(size); setTextColor(color); textAlignment = View.TEXT_ALIGNMENT_GRAVITY; gravity = Gravity.START }
    private fun TextView.oneLine() { setSingleLine(); ellipsize = TextUtils.TruncateAt.END; textDirection = View.TEXT_DIRECTION_FIRST_STRONG; textAlignment = View.TEXT_ALIGNMENT_VIEW_START }
    private fun TextView.put(value: String) { if (!TextUtils.equals(text, value)) text = value }
    private fun View.show(on: Boolean) { val v = if (on) View.VISIBLE else View.GONE; if (visibility != v) visibility = v }

    private fun field(name: Int) = EditText(activity).apply {
        id = name
        sp(16f)
        // In landscape the keyboard would otherwise put a field of its own over the whole chat.
        imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
        setTextColor(look.text)
        setHintTextColor(Style.alpha(look.text, 0.6f))
        highlightColor = Style.alpha(look.accent, 0.35f)
        setPadding(s.dp(14), s.dp(11), s.dp(14), s.dp(11))
        minimumHeight = s.dp(48)
        gravity = Gravity.START or Gravity.CENTER_VERTICAL
        textDirection = View.TEXT_DIRECTION_FIRST_STRONG
        background = s.box(look.background, s.fieldRadius, s.line)
        setOnFocusChangeListener { _, on -> background = s.box(look.background, s.fieldRadius, if (on) look.accent else s.line) }
        // Its own accent colour is the platform's, which is nobody's.
        if (Build.VERSION.SDK_INT >= 29) for (d in listOf(textCursorDrawable, textSelectHandle, textSelectHandleLeft, textSelectHandleRight)) d?.mutate()?.setTint(look.accent)
        if (Build.VERSION.SDK_INT >= 26) importantForAutofill = if (name == R.id.ziplogger_email) View.IMPORTANT_FOR_AUTOFILL_YES else View.IMPORTANT_FOR_AUTOFILL_NO
        isSaveEnabled = false
    }

    private fun button(label: String, primary: Boolean) = Button(activity, null, 0).apply {
        text = label
        sp(15f)
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        gravity = Gravity.CENTER
        setTextColor(if (primary) look.onAccent else look.text)
        minimumHeight = s.dp(48)
        setPadding(s.dp(16), s.dp(8), s.dp(16), s.dp(8))
        background = if (primary) s.pressable(s.box(look.accent, s.buttonRadius), Style.alpha(look.onAccent, 0.3f), s.buttonRadius) else s.pressable(s.box(0, s.buttonRadius, s.line), s.soft, s.buttonRadius)
        isClickable = true
        isFocusable = true
    }

    private fun icon(name: Int, d: Icon, label: String, click: () -> Unit) = ImageButton(activity, null, 0).apply {
        id = name
        setImageDrawable(d)
        scaleType = ImageView.ScaleType.CENTER
        contentDescription = label
        background = s.pressable(null, Style.alpha(look.onAccent, 0.25f), s.dp(24).toFloat())
        isClickable = true
        isFocusable = true
        setOnClickListener { click() }
    }

    private companion object {
        const val EMAIL = "ziploggerEmail"
    }
}
