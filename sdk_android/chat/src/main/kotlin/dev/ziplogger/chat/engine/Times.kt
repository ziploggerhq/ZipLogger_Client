package dev.ziplogger.chat.engine

/** The times in ZipLogger's answers. java.time is only there from Android 8, and a library cannot ask an app to switch on desugaring. */
internal object Times {
    private val ISO = Regex("""(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):?(\d\d))""")
    private const val DAY = 86_400_000L

    fun parse(text: String?): Long? {
        val g = ISO.matchEntire(text ?: return null)?.groupValues ?: return null
        fun n(i: Int) = g[i].ifEmpty { "0" }.toLong()
        if (n(2) !in 1..12 || n(3) !in 1..31) return null
        val zone = (n(9) * 60 + n(10)) * 60_000 * (if (g[8] == "-") -1 else 1)
        return days(n(1), n(2), n(3)) * DAY + ((n(4) * 60 + n(5)) * 60 + n(6)) * 1000 + g[7].padEnd(3, '0').take(3).toLong() - zone
    }

    fun format(ms: Long): String {
        val time = Math.floorMod(ms, DAY)
        // Days since 1970 to a date, counting years from March: http://howardhinnant.github.io/date_algorithms.html
        val z = Math.floorDiv(ms, DAY) + 719_468
        val era = Math.floorDiv(z, 146_097L)
        val doe = z - era * 146_097
        val yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365
        val doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        val mp = (5 * doy + 2) / 153
        val month = if (mp < 10) mp + 3 else mp - 9
        val year = yoe + era * 400 + if (month <= 2) 1 else 0
        fun two(n: Long) = n.toString().padStart(2, '0')
        return "${year.toString().padStart(4, '0')}-${two(month)}-${two(doy - (153 * mp + 2) / 5 + 1)}T${two(time / 3_600_000)}:${two(time / 60_000 % 60)}:${two(time / 1000 % 60)}.${(time % 1000).toString().padStart(3, '0')}Z"
    }

    private fun days(year: Long, month: Long, day: Long): Long {
        val y = if (month <= 2) year - 1 else year
        val era = Math.floorDiv(y, 400L)
        val yoe = y - era * 400
        val doy = (153 * (if (month > 2) month - 3 else month + 9) + 2) / 5 + day - 1
        return era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
    }
}
