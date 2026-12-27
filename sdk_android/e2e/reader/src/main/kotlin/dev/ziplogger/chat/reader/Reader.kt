package dev.ziplogger.chat.reader

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Rect
import android.util.Base64
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject

/** Answers `am broadcast -a dev.ziplogger.chat.READ` with everything on the screen, and what was announced. */
class Reader : AccessibilityService() {
    private val said = ArrayList<String>()

    private val answer = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val nodes = JSONArray()
            for (w in windows) w.root?.let { read(it, nodes, 0) }
            val all = JSONObject().put("nodes", nodes).put("said", JSONArray(said))
            resultData = Base64.encodeToString(all.toString().toByteArray(), Base64.NO_WRAP)
        }
    }

    override fun onServiceConnected() {
        // What is there now, and not what was there at the last event.
        setCacheEnabled(false)
        registerReceiver(answer, IntentFilter("dev.ziplogger.chat.READ"), RECEIVER_EXPORTED)
    }

    private fun read(n: AccessibilityNodeInfo, to: JSONArray, depth: Int) {
        val r = Rect().also(n::getBoundsInScreen)
        if (n.isVisibleToUser) to.put(JSONObject().put("text", n.text?.take(6000) ?: "").put("desc", n.contentDescription ?: "").put("hint", n.isShowingHintText).put("id", n.viewIdResourceName ?: "").put("kind", n.className ?: "").put("app", n.packageName ?: "")
            .put("enabled", n.isEnabled).put("click", n.isClickable).put("at", JSONArray(listOf(r.left, r.top, r.right, r.bottom))))
        if (depth < 60) for (i in 0 until n.childCount) n.getChild(i)?.let { read(it, to, depth + 1) }
    }

    override fun onAccessibilityEvent(e: AccessibilityEvent) {
        if (e.eventType == AccessibilityEvent.TYPE_ANNOUNCEMENT) { said.add(e.text.joinToString(" ")); if (said.size > 50) said.removeAt(0) }
    }
    override fun onInterrupt() {}
}
