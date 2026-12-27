package dev.ziplogger.chat.sample

import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.webkit.WebView
import dev.ziplogger.chat.ZipLoggerChat
import dev.ziplogger.chat.ZipLoggerChatLook
import dev.ziplogger.chat.ZipLoggerChatOptions

class SampleApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // For e2e/page.mjs, which looks into the page. This is the sample's own doing: the SDK never switches it on.
        WebView.setWebContentsDebuggingEnabled(true)
        startChat(this)
        // A message that arrives while the app is in front, as FirebaseMessagingService.onMessageReceived gets it, and one the user pressed
        // in a banner of the app's own (`pressed`). For e2e/run.mjs.
        val arrived = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                val data = mapOf("zl_chat" to (i.getStringExtra("zl_chat") ?: ""))
                if (i.hasExtra("pressed")) ZipLoggerChat.handleNotification(data, c)
                resultData = "showing=" + ZipLoggerChat.isShowing(data)
            }
        }
        val name = IntentFilter("dev.ziplogger.chat.sample.ARRIVED")
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(arrived, name, RECEIVER_EXPORTED)
    }

    companion object {
        private fun kept(c: Context) = c.getSharedPreferences("sample", MODE_PRIVATE)
        fun look(c: Context) = ZipLoggerChatLook.valueOf(kept(c).getString("look", null) ?: "AUTO")
        fun setLook(c: Context, look: ZipLoggerChatLook) { kept(c).edit().putString("look", look.name).apply(); startChat(c) }

        fun startChat(c: Context) {
            val options = ZipLoggerChatOptions()
            options.endpoint = "http://10.0.2.2:15960"        // e2e/server.mjs on this computer
            options.look = look(c)
            ZipLoggerChat.start(c, "zk_sample", options)
        }
    }
}
