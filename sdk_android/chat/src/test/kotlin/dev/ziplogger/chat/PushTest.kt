package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.Push
import org.junit.Assert.assertEquals
import org.junit.Test

private class Device(handle: (Call) -> Answer?) {
    val timers = Timers()
    val wire = Wire(handle)
    var owner: Pair<String, String?>? = "a|" to null
    val p = Push(wire::post, timers, { "en" }, { owner }, {}, { throw it })
    fun set(token: String?) { p.set(token); wire.settle() }
    /** What waits is run, and answered; how long it waited. */
    fun pass(): List<Long> { val w = timers.run(); wire.settle(); return w }
}

class PushTest {
    private val offline = Answer(0)
    private val fine = Answer(200)

    @Test fun `without an answer it is tried again, less and less often`() {
        val d = Device { offline }
        d.set("t")
        assertEquals(listOf(5, 10, 20, 40, 80, 160, 300, 300).map { listOf(it * 1000L) }, List(8) { d.pass() })
        assertEquals(9, d.wire.calls.size)
    }

    @Test fun `not before ZipLogger wants to hear of it again`() {
        val d = Device { Answer(429, null, 60_000) }
        d.set("t")
        assertEquals(listOf(60_000L), d.timers.waiting())
    }

    @Test fun `after a success the waiting starts from the beginning`() {
        var up = false
        val d = Device { if (up) fine else offline }
        d.set("t"); d.pass(); d.pass()
        up = true; d.pass(); assertEquals(listOf<Long>(), d.timers.waiting())
        up = false; d.set("t2"); assertEquals(listOf(5_000L), d.timers.waiting())
    }

    @Test fun `there is one timer, however often it is told to look`() {
        val d = Device { offline }
        d.p.set("t"); d.p.sync(); d.p.sync(); d.wire.settle()
        assertEquals(1 to listOf(5_000L), d.wire.calls.size to d.timers.waiting())
        d.p.sync(); d.wire.settle()
        assertEquals(2 to listOf(10_000L), d.wire.calls.size to d.timers.waiting())
    }

    @Test fun `no is no, and nothing waits after it`() {
        for (status in listOf(400, 401, 403)) {
            val d = Device { Answer(status) }
            d.set("t"); d.p.sync(); d.wire.settle()
            assertEquals(1 to listOf<Long>(), d.wire.calls.size to d.timers.waiting())
            d.set(null)
            assertEquals(listOf("subscriptions", "unsubscribe"), d.wire.paths()); assertEquals(listOf<Long>(), d.timers.waiting())
        }
    }

    @Test fun `stopped, nothing waits and nothing more is said`() {
        val d = Device { offline }
        d.set("t"); d.p.stop(); assertEquals(listOf<Long>(), d.timers.waiting())
        d.p.sync(); d.wire.settle(); assertEquals(1, d.wire.calls.size)
        val late = Device { offline }
        late.p.set("t"); late.p.stop(); late.wire.settle()
        assertEquals(1 to listOf<Long>(), late.wire.calls.size to late.timers.waiting())
    }

    @Test fun `not registered while it is not known for whom, but taken off all the same`() {
        val d = Device { fine }
        d.owner = null; d.set("t"); assertEquals(0, d.wire.calls.size)
        d.p.left(); d.wire.settle(); assertEquals(listOf("unsubscribe"), d.wire.paths())
        d.owner = "u|" to "secret"; d.p.sync(); d.wire.settle()
        assertEquals("secret", d.wire.calls.last().text("chatToken")); assertEquals(2, d.wire.calls.size)
    }

    @Test fun `the user changes while the device is registered, and it is registered again`() {
        val d = Device { null }
        d.p.set("t"); d.owner = "u|" to "secret"
        d.wire.free(fine)
        assertEquals(listOf(null, "secret"), d.wire.calls.map { it.text("chatToken") })
        d.wire.free(fine); d.p.sync(); d.wire.settle()
        assertEquals(2, d.wire.calls.size)
    }
}
