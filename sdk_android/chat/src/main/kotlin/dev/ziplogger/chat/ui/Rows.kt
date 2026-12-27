package dev.ziplogger.chat.ui

import android.content.Context
import android.text.format.DateFormat
import dev.ziplogger.chat.engine.Labels
import dev.ziplogger.chat.engine.Message
import dev.ziplogger.chat.engine.Sending
import dev.ziplogger.chat.engine.Times
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal enum class Kind { OLDER, THEIRS, MINE, BY, DAY, FAILED }

/** One line of the thread. `key` stays the same as long as it is the same thing. */
internal data class Row(val kind: Kind, val key: String, val text: String, val mine: Boolean = false, val waiting: Boolean = false, val id: String = "")

/** Days and times as this phone writes them. Kept, because a long conversation is gone through at every change. */
internal class Clock(context: Context, locale: Locale) {
    class Stamp(val ms: Long, val day: String, val time: String)
    private val day = SimpleDateFormat(DateFormat.getBestDateTimePattern(locale, "EEEMMMd"), locale)
    private val time = SimpleDateFormat(DateFormat.getBestDateTimePattern(locale, if (DateFormat.is24HourFormat(context)) "Hm" else "hma"), locale)
    private val known = HashMap<String, Stamp?>()

    fun of(at: String?): Stamp? = if (at == null) null else known.getOrPut(at) { Times.parse(at)?.let { Stamp(it, day.format(Date(it)), time.format(Date(it))) } }
}

/** The thread as chat.js draws it: earlier messages or the greeting, a line for each day, who and when, and the messages. */
internal fun rowsOf(messages: List<Message>, more: Boolean, greeting: String?, teamName: String?, labels: Labels, clock: Clock): List<Row> {
    val rows = ArrayList<Row>(messages.size * 2 + 2)
    if (more) rows.add(Row(Kind.OLDER, "older", labels["older"])) else if (!greeting.isNullOrEmpty()) rows.add(Row(Kind.THEIRS, "hi", greeting))
    var before: Message? = null
    var last: Clock.Stamp? = null
    for (m in messages) {
        val at = clock.of(m.at)
        if (at != null && at.day != last?.day) rows.add(Row(Kind.DAY, "d${at.day}", at.day))
        if (before == null || before.mine != m.mine || before.name != m.name || (at != null && last != null && at.ms - last.ms > 600_000)) {
            val who = if (m.mine) labels["you"] else m.name?.ifEmpty { null } ?: teamName?.ifEmpty { null } ?: labels["team"]
            rows.add(Row(Kind.BY, "b${m.id}", listOfNotNull(who, at?.time).joinToString(" · ") { "\u2068$it\u2069" }, m.mine))
        }
        rows.add(Row(if (m.mine) Kind.MINE else Kind.THEIRS, "m${m.id}", m.text, m.mine, m.state != null, m.id))
        if (m.state == Sending.FAILED) rows.add(Row(Kind.FAILED, "f${m.id}", labels["notSent"], true, id = m.id))
        before = m
        last = at
    }
    return rows
}
