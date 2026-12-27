package dev.ziplogger.chat.engine

import org.json.JSONObject

/** The workspace's look, with the defaults and rules of look() in the browser SDK: only colours that are colours get through. */
internal data class Look(val accent: Int, val onAccent: Int, val background: Int, val text: Int, val radius: Float, val dark: Boolean) {
    /** The second colour of the header: the accent, away from the text on it. */
    val deeper: Int = run {
        fun light(c: Int) = (c shr 16 and 255) * 0.299 + (c shr 8 and 255) * 0.587 + (c and 255) * 0.114
        val to = if (light(onAccent) > light(accent)) 0 else 255
        fun part(shift: Int) = Math.round((accent shr shift and 255) * 0.78 + to * 0.22).toInt() shl shift
        OPAQUE or part(16) or part(8) or part(0)
    }

    companion object {
        private const val OPAQUE = 0xFF shl 24
        private val HEX = Regex("#[0-9a-fA-F]{6}")

        fun mode(theme: JSONObject?) = theme?.text("theme") ?: "light"
        fun isDark(theme: JSONObject?, systemIsDark: Boolean) = mode(theme).let { it == "dark" || (it == "auto" && systemIsDark) }

        fun of(theme: JSONObject?, systemIsDark: Boolean): Look {
            val dark = isDark(theme, systemIsDark)
            fun pick(key: String, fallback: Int) = OPAQUE or (theme?.text(key)?.takeIf(HEX::matches)?.drop(1)?.toInt(16) ?: fallback)
            val radius = (theme?.opt("radius") as? Number)?.toFloat()?.takeIf { it.isFinite() } ?: 12f
            return Look(pick("accentColor", 0x2563eb), pick("accentTextColor", 0xffffff), pick("background", if (dark) 0x1f2937 else 0xffffff),
                pick("textColor", if (dark) 0xf3f4f6 else 0x1f2933), radius.coerceIn(0f, 48f), dark)
        }
    }
}

/** A piece of a message: text, or an address in it. */
internal data class Part(val text: String, val href: String? = null)

internal object Links {
    // What a browser counts as a space, which is more than what `\s` is here.
    private const val SPACE = "\\s\\u000b\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"
    private val FOUND = Regex("https?://[^$SPACE<>\"]{3,2000}", RegexOption.IGNORE_CASE)
    private val ADDRESS = Regex("(https?)://([^/?#$SPACE<>\"\\\\^`{|}%@]+?)(:\\d{1,5})?(?:[/?#].*)?", RegexOption.IGNORE_CASE)

    private fun clean(url: String?) = url?.takeIf { it.length in 1..2048 && it.none { c -> c < ' ' || c == '\u007f' || c == '\\' } }

    /** An address a user may be sent to, or null: http or https, without a name or password in it. */
    fun safe(url: String?): String? = clean(url)?.takeIf(ADDRESS::matches)

    /** An https address of a picture, or null. */
    fun picture(url: String?): String? = safe(url)?.takeIf { it.startsWith("https:", ignoreCase = true) }

    /** Plain text with the addresses in it as links. For what people write, where nothing else is markup. */
    fun inText(text: String): List<Part> {
        val parts = ArrayList<Part>()
        var at = 0
        for (m in FOUND.findAll(text)) {
            // The full stop after an address ends the sentence, and a bracket closes what was opened before it.
            var url = m.value.trimEnd { it in ".,;:!?'*" }
            if (url.endsWith(')') && '(' !in url) url = url.trimEnd { it in ").,;:!?" }
            safe(url) ?: continue
            if (m.range.first > at) parts.add(Part(text.substring(at, m.range.first)))
            parts.add(Part(url, url))
            at = m.range.first + url.length
        }
        if (at < text.length) parts.add(Part(text.substring(at)))
        return parts
    }
}

/** What an email field of a web page accepts (the HTML standard's own pattern). */
internal object Email {
    private val VALID = Regex("""[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*""")
    fun ok(text: String) = text.length <= 320 && VALID.matches(text)
}

/** The texts of the chat, by the keys and with the English of the browser SDK. */
internal class Labels(private val replaced: Map<String, String> = emptyMap()) {
    operator fun get(key: String): String = replaced[key] ?: ENGLISH.getValue(key)
    fun json(): JSONObject = JSONObject().also { for ((k, v) in replaced) it.put(k, v) }

    companion object {
        val ENGLISH = mapOf(
            "close" to "Close", "send" to "Send", "invalid" to "Please check this answer.", "retry" to "Try again", "unread" to "New", "chat" to "Chat",
            "conversation" to "Conversation", "conversations" to "Conversations", "newConversation" to "New conversation", "writeMessage" to "Write a message…",
            "you" to "You", "team" to "Support", "older" to "Earlier messages", "notSent" to "Not sent.", "chatEmail" to "Your email, in case you leave before we answer (optional)",
        )
    }
}

/** JSON as a literal inside a script: what could end the script or a line of it is written as an escape. */
internal fun JSONObject.asLiteral(): String = toString().replace("<", "\\u003c").replace(">", "\\u003e").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
