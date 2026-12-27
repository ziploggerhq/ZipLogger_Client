package dev.ziplogger.chat

import android.util.Log

/** How the chat is drawn. Both show the same conversations. */
public enum class ZipLoggerChatLook {
    /** What the workspace chose in ZipLogger → Engage → Settings → Chat. */
    AUTO,
    /** Android's own controls. */
    NATIVE,
    /** The panel of the browser SDK, in a web view. */
    WEB,
}

/** Everything here can be left as it is. Later changes to it have no effect; call [ZipLoggerChat.start] again. */
public class ZipLoggerChatOptions {
    /** Where ZipLogger is. https only, except for `localhost`, `127.0.0.1` and `10.0.2.2` (this computer, seen from the emulator). */
    public var endpoint: String = "https://app.ziplogger.ai"
        set(value) { field = given("endpoint", value, field) }

    public var look: ZipLoggerChatLook = ZipLoggerChatLook.AUTO
        set(value) { field = given("look", value, field) }

    /** Texts that replace the English ones, by name: `send`, `writeMessage`, `newConversation`, … The README has them all. */
    public var labels: Map<String, String> = emptyMap()
        set(value) { field = given("labels", value, field) }

    /** Shown to your team beside a conversation. The version name of the app when this is null. */
    public var appVersion: String? = null

    private fun <T : Any> given(name: String, value: T, before: T): T = orNull(value) ?: before.also { Log.w(ZipLoggerChat.TAG, "$name: null is ignored") }
}

/** What Java gives can be null whatever its type says here. The build leaves out the checks Kotlin would throw from. */
internal fun <T : Any> orNull(value: T?): T? = value

public fun interface UnreadListener { public fun onUnreadChange(unread: Int) }

public fun interface AvailableListener { public fun onAvailableChange(available: Boolean) }
