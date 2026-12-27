package dev.ziplogger.chat.sample

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import dev.ziplogger.chat.ZipLoggerChat
import dev.ziplogger.chat.ZipLoggerChatLook
import java.io.Closeable

class MainActivity : Activity() {
    private val listeners = ArrayList<Closeable>()
    private lateinit var badge: TextView
    private lateinit var state: TextView
    private lateinit var open: Button
    private lateinit var look: Button

    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        badge = TextView(this).apply { id = R.id.badge; textSize = 18f }
        state = TextView(this).apply { id = R.id.state }
        open = button(R.id.open, "Chat with us") { ZipLoggerChat.open(this) }
        look = button(R.id.look, "") {
            val all = ZipLoggerChatLook.entries
            SampleApp.setLook(this, all[(SampleApp.look(this).ordinal + 1) % all.size])
            show()
        }
        val user = EditText(this).apply { id = R.id.user; hint = "User id"; setSingleLine() }
        val page = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 48)
            for (v in listOf(open, badge, user, button(R.id.sign_in, "Sign in") { ZipLoggerChat.identify(user.text.toString()); show() }, button(R.id.sign_out, "Sign out") { ZipLoggerChat.logout(); show() }, look, state)) addView(v)
        }
        setContentView(ScrollView(this).apply { fitsSystemWindows = true; addView(page) })
        listeners.add(ZipLoggerChat.onUnreadChange { show() })
        listeners.add(ZipLoggerChat.onAvailableChange { show() })
        // An activity that Android makes again gets the intent of its first start again: that was answered already.
        if (saved == null) take(intent)
        show()
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); take(intent); show() }

    override fun onDestroy() { for (l in listeners) l.close(); super.onDestroy() }

    /** What the tests ask for (e2e/run.mjs), and a notification that was opened. */
    private fun take(i: Intent) {
        i.getStringExtra("look")?.let { SampleApp.setLook(this, ZipLoggerChatLook.valueOf(it)) }
        if (i.hasExtra("sign_out")) ZipLoggerChat.logout()
        i.getStringExtra("user")?.let { ZipLoggerChat.identify(it, i.getStringExtra("hash"), i.getStringExtra("name")) }
        i.getStringExtra("push")?.let { ZipLoggerChat.setPushToken(it.takeIf { t -> t != "none" }) }
        if (i.hasExtra("open")) state.text = getString(android.R.string.ok).takeIf { ZipLoggerChat.open(this, i.getStringExtra("message")) } ?: "not opened"
        if (i.hasExtra("nulls")) { Nulls.give(this); state.text = "nothing was thrown" }
        for (k in listOf("look", "sign_out", "user", "push", "open", "nulls")) i.removeExtra(k)
        ZipLoggerChat.handleNotification(i, this)
    }

    private fun show() {
        open.visibility = if (ZipLoggerChat.isAvailable) View.VISIBLE else View.GONE
        badge.text = "Unread: ${ZipLoggerChat.unread}"
        look.text = "Look: ${SampleApp.look(this)}"
    }

    private fun button(name: Int, label: String, click: () -> Unit) = Button(this).apply { id = name; text = label; setOnClickListener { click() } }
}
