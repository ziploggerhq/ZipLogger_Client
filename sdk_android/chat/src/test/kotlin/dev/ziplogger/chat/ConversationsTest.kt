package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.Secret
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The tests of the chat's store in sdk_browser/test/engage.test.mjs, one by one, and a few for what is only so on a phone. */
class ConversationsTest {
    private val offline = Answer(0)

    @Test fun `a user who never wrote costs no request, the first message makes the secret and starts the conversation`() {
        var n = 0L
        val x = Chat { if (it.path == "messages") saved(it, ++n) else if (it.path == "conversations") list() else page(it.text("conversation")!!) }
        x.c.soon(0); x.pass()
        assertEquals(listOf<Any>() to listOf<Long>(), x.calls to x.waiting())
        x.c.send("one"); x.c.send("two", "a@b.co")
        assertEquals(listOf("one" to "sending", "two" to "sending"), x.shown())
        x.settle()
        assertEquals(listOf("one" to true, "two" to false), x.sent().map { it.text("message") to it.body.getBoolean("start") })
        assertEquals(1, x.sent().map { it.text("token") }.toSet().size)
        assertTrue(x.sent()[0].text("token")!!.matches(Regex("[a-zA-Z0-9]{32,128}")))
        assertEquals("a@b.co", x.sent()[1].text("email"))
        assertEquals(listOf("one" to null, "two" to null), x.shown())
    }

    @Test fun `a message is tried again with the same id, then waits for the user, and what follows does not overtake it`() {
        var up = false
        val x = Chat { if (it.path != "messages") list() else if (up) saved(it, if (it.text("message") == "one") 1 else 2) else offline }
        x.c.send("one"); x.c.send("two")
        x.settle()
        assertEquals(listOf(2_000L), x.pass()); assertEquals(listOf(6_000L), x.pass())
        assertEquals(listOf("one" to "failed", "two" to "failed"), x.shown())
        assertEquals(setOf("one"), x.calls.map { it.text("message") }.toSet())
        assertEquals(1, x.calls.map { it.text("id") }.toSet().size)
        up = true
        for (m in x.c.messages()) x.c.again(m.id)
        x.settle()
        assertEquals(listOf("one" to null, "two" to null), x.shown())
    }

    @Test fun `written just before the app was closed, the next start sends it, once`() {
        val first = Chat { null }
        first.c.send("bye")
        // The user who has a name now is the same one.
        assertEquals(listOf("bye"), Chat("dana", shelf = Memory(first.shelf.text)) { null }.c.messages().map { it.text })
        val next = Chat(secrets = first.secrets, shelf = first.shelf) { if (it.path == "messages") saved(it) else list() }
        assertEquals(listOf("bye"), next.c.messages().map { it.text })
        next.c.flush(); next.settle()
        assertEquals(first.calls[0].text("id") to first.calls[0].text("token"), next.calls[0].text("id") to next.calls[0].text("token"))
        // For somebody else on the same phone it is not there.
        val dana = Chat("dana") { null }
        dana.c.send("mine")
        for (user in listOf("gil", null)) assertEquals(0, Chat(user, shelf = Memory(dana.shelf.text)) { null }.c.messages().size)
    }

    @Test fun `a deleted conversation, what is written next starts another one`() {
        var gone = false
        val x = Chat { if (it.path == "messages") (if (gone && !it.body.getBoolean("start")) Answer(404) else saved(it)) else list() }
        x.send("first")
        val old = x.c.current()!!
        gone = true
        x.send("Hello?")
        val (before, after) = x.sent().drop(1)
        assertEquals(listOf(old, false, true), listOf(before.text("conversation"), before.body.getBoolean("start"), after.body.getBoolean("start")))
        assertNotEquals(old, after.text("conversation"))
        assertEquals(before.text("id"), after.text("id"))
        assertEquals(after.text("conversation"), x.c.current())
        assertEquals(listOf(after.text("conversation")), x.c.list().map { it.id })
    }

    @Test fun `a full conversation stays in the list, and the words move only once`() {
        val x = Chat { if (it.path == "messages") (if (it.text("message") == "first") saved(it) else Answer(409)) else list() }
        x.send("first")
        val old = x.c.current()
        x.send("more")
        assertEquals(3, x.sent().size)
        assertEquals(listOf(old), x.c.list().map { it.id })
        assertEquals(listOf("more" to "failed"), x.shown())
    }

    @Test fun `each person has their own secret, and what was written before signing in comes along`() {
        val x = Chat { if (it.path == "messages") saved(it) else list() }
        x.send("hi")
        val anonymous = x.calls[0].text("token")!!
        x.user = "dana"; x.c.reset()
        assertEquals(Secret(anonymous, null), x.c.secret(false))
        // Somebody else on this phone starts with nothing.
        x.user = "gil"; x.c.reset()
        assertNull(x.c.secret(false))
        // Dana wrote again before signing in: her secret stays, the other is handed over once.
        x.user = null; x.c.reset()
        x.send("me again")
        val second = x.sent().last().text("token")!!
        assertNotEquals(anonymous, second)
        x.user = "dana"; x.c.reset()
        x.look()
        assertEquals(anonymous to second, x.calls.last().text("token") to x.calls.last().text("earlier"))
        assertEquals(Secret(anonymous, null), x.c.secret(false))
    }

    @Test fun `a phone keeps the secrets of five people`() {
        val x = Chat { list() }
        for (i in 1..7) { x.user = "u$i"; x.c.reset(); x.c.secret(true) }
        val again = Chat("u7", x.secrets) { list() }
        assertNotNull(again.c.secret(false))
        again.user = "u3"; assertNotNull(again.c.secret(false))
        again.user = "u2"; assertNull(again.c.secret(false))
    }

    @Test fun `how often it looks, seconds while it is read, seldom when closed, never in the background, and less after a failure`() {
        var status = 200
        val x = Chat(shelf = Memory("""{"at":"c1"}""")) {
            if (status != 200) Answer(status) else if (it.path == "conversations") list(row("c1")) else page("c1", if (it.long("after") != null) emptyList() else listOf(message(1, "m1", "visitor", "x")))
        }
        x.c.secret(true)
        x.look()
        assertEquals(listOf(4000L), x.waiting())
        x.pass()
        assertEquals(listOf("conversations", "thread", "thread"), x.wire.paths())
        assertEquals(listOf(null, null, 1L), x.calls.map { it.long("after") })
        x.open = false; x.pass(); assertEquals(listOf(30_000L), x.waiting())
        x.now += 5 * 3_600_000L; x.pass(); assertEquals(listOf(120_000L), x.waiting())
        x.now += 30 * 86_400_000L; x.pass(); assertEquals(listOf<Long>(), x.waiting())
        x.open = true
        status = 503; x.look(); assertEquals(listOf(5000L), x.waiting()); x.pass(); assertEquals(listOf(10_000L), x.waiting())
        status = 403; x.pass(); assertEquals(listOf(900_000L), x.waiting())
        val before = x.calls.size
        status = 200; x.awake = false; x.pass(); assertEquals(listOf<Long>(), x.waiting())
        assertEquals(before, x.calls.size)
    }

    @Test fun `an answer is told once, from the list while the panel is closed, from the thread while it is open`() {
        var unread = 0
        val messages = arrayListOf(message(1, "m1", "visitor", "x"))
        val x = Chat(shelf = Memory("""{"at":"c1"}""")) { if (it.path == "conversations") list(row("c1", unread)) else page("c1", messages.filter { m -> m.getLong("n") > (it.long("after") ?: 0) }) }
        x.c.secret(true); x.open = false
        x.look(); assertNull(x.arrived)
        unread = 1; x.look(); assertEquals("c1", x.arrived); assertEquals(1, x.c.unread())
        x.arrived = null; x.look(); assertNull(x.arrived)
        messages.add(message(3, "m3", "team", "y"))
        x.open = true; x.look()
        assertEquals(0, x.c.unread()); assertNull(x.arrived)
        unread = 0
        messages.add(message(4, "m4", "team", "z")); x.look()
        assertEquals("c1", x.arrived)
        assertEquals(listOf(1L, 3L, 4L), x.c.messages().map { it.n })
    }

    @Test fun `the answers that just came are told with their own words, in order, and not what was there before`() {
        val messages = arrayListOf(message(1, "m1", "team", "old"))
        val x = Chat(shelf = Memory("{\"at\":\"c1\"}")) { if (it.path == "conversations") list(row("c1", if (messages.size > 1) 2 else 0)) else page("c1", messages.filter { m -> m.getLong("n") > (it.long("after") ?: 0) }) }
        x.c.secret(true)
        x.look(); assertEquals(0, x.came.size)
        messages.add(message(2, "m2", "team", "a")); messages.add(message(3, "m3", "visitor", "from another phone")); messages.add(message(4, "m4", "team", "b"))
        // The list says so first, and has only the count.
        x.now += 31_000; x.look()
        assertEquals("c1", x.arrived)
        assertEquals(listOf("c1" to listOf("a", "b")), x.came)
        x.look(); assertEquals(1, x.came.size)
    }

    @Test fun `a message whose answer is late is shown once when the thread has it, and not sent again`() {
        val there = arrayListOf<org.json.JSONObject>()
        var id = ""
        val x = Chat {
            when (it.path) {
                "messages" -> { id = it.text("conversation")!!; there.add(message(there.size + 1L, it.text("id")!!, "visitor", it.text("message")!!)); if (it.text("message") == "two") null else saved(it, there.size.toLong()) }
                "conversations" -> list(row(id))
                else -> page(id, there.filter { m -> m.getLong("n") > (it.long("after") ?: 0) })
            }
        }
        x.send("one"); x.send("two")
        assertEquals(listOf("one" to null, "two" to "sending"), x.shown())
        x.look()
        assertEquals(listOf("one" to null, "two" to null), x.shown())
        assertFalse(x.shelf.text!!.contains("two"))
        x.wire.free(offline)
        assertEquals(listOf("one" to null, "two" to null), x.shown())
        x.send("three")
        assertEquals(listOf("one", "two", "three"), x.sent().map { it.text("message") })
    }

    @Test fun `a conversation the list does not know yet, from a notification, is read at once`() {
        val rows = arrayListOf(row("c1"))
        val x = Chat { if (it.path == "conversations") list(*rows.toTypedArray()) else page(it.text("conversation")!!, listOf(message(1, "m1", "team", "Hello from us"))) }
        x.c.secret(true); x.look(); assertEquals(listOf("conversations"), x.wire.paths())
        rows.add(row("c2")); x.now += 1000; x.c.open("c2"); x.pass()
        assertEquals(listOf("conversations", "conversations", "thread"), x.wire.paths())
        assertEquals(listOf("Hello from us" to null), x.shown())
    }

    @Test fun `while the secrets cannot be read no new one is made, and what is written waits for the old one`() {
        val secrets = Memory().also { it.settled = false }
        val x = Chat(secrets = secrets) { if (it.path == "messages") saved(it) else list() }
        assertNull(x.c.secret(true))
        x.send("one"); x.look()
        assertEquals(0, x.calls.size); assertEquals(listOf("one" to "sending"), x.shown())
        secrets.settle("{\"tokens\":[[\"\",\"theOldOne\"]]}"); x.settle()
        assertEquals(listOf("one" to "theOldOne"), x.sent().map { it.text("message") to it.text("token") })
        assertEquals(listOf("one" to null), x.shown())
    }

    @Test fun `both sides write at once, an answer saved just before the user's message is still fetched`() {
        val messages = arrayListOf(message(1, "m1", "visitor", "x"))
        val x = Chat(shelf = Memory("""{"at":"c1"}""")) {
            when (it.path) {
                "conversations" -> list(row("c1"))
                "thread" -> page("c1", messages.filter { m -> m.getLong("n") > (it.long("after") ?: 0) })
                else -> { messages.add(message(3, it.text("id")!!, "visitor", it.text("message")!!)); saved(it, 3, 1) }
            }
        }
        x.c.secret(true)
        x.look()
        messages.add(message(2, "m2", "team", "y"))
        x.send("me too")
        assertEquals("c1", x.arrived)
        x.look()
        assertEquals(listOf(1L, 2L, 3L), x.c.messages().map { it.n })
    }

    @Test fun `somebody signs in while a request is on its way, looking goes on, and what they had not sent goes out`() {
        var held = false
        val x = Chat { if (it.path == "messages") saved(it) else if (!held) { held = true; null } else list() }
        x.c.secret(true)
        x.c.look()
        x.user = "dana"; x.c.reset(); x.c.soon(300); x.pass()
        x.wire.free(list())
        assertEquals(listOf(0L), x.waiting())
        x.pass()
        assertEquals(1, x.waiting().size)

        val stuck = Chat { null }
        stuck.c.send("bye")
        val next = Chat("dana", stuck.secrets, stuck.shelf) { if (it.path == "messages") saved(it) else list() }
        next.c.flush(); next.settle()
        assertEquals(listOf("bye" to null), next.shown())
    }

    @Test fun `somebody else signs in while a message is on its way, it is neither shown to them nor sent by them`() {
        val x = Chat("dana") { null }
        x.c.send("private")
        x.user = "gil"; x.c.reset(); x.c.keep()
        x.wire.free(saved(x.calls[0]))
        assertEquals(0, x.c.messages().size); assertEquals(0, x.c.list().size)
        assertFalse(x.shelf.text!!.contains("private"))
        x.c.flush(); x.pass()
        assertEquals(1, x.sent().size)
    }

    @Test fun `a list that was on its way when a conversation started does not take it away`() {
        val x = Chat { if (it.path == "messages") saved(it) else null }
        x.c.secret(true)
        x.c.look()
        x.send("new here")
        x.wire.free(list())
        assertEquals(listOf("new here"), x.c.messages().map { it.text })
        assertNotNull(x.c.current())
    }

    @Test fun `an answer that breaks off is an answer that did not come`() {
        var broken = true
        val x = Chat { if (broken) Answer(200, null) else if (it.path == "messages") saved(it) else list() }
        x.c.secret(true)
        x.look()
        assertEquals(listOf(5000L), x.waiting())
        x.send("one"); x.pass(); x.pass()
        assertEquals(listOf("one" to "failed"), x.shown())
        broken = false; x.c.again(x.c.messages()[0].id); x.settle()
        assertEquals(listOf("one" to null), x.shown())
        assertEquals(0, x.problems.size)
    }

    @Test fun `half an answer, with what is needed missing, is no answer either`() {
        val x = Chat { ok(org.json.JSONObject().put("conversations", org.json.JSONArray().put(org.json.JSONObject()))) }
        x.c.secret(true); x.look()
        assertEquals(listOf(5000L), x.waiting()); assertEquals(0, x.problems.size)
    }

    @Test fun `earlier messages come in before the others, and a long absence is read page by page`() {
        val all = (1L..120L).map { message(it, "m$it", "team", "t$it") }
        var last = 100L
        val x = Chat(shelf = Memory("""{"at":"c1"}""")) {
            if (it.path == "conversations") list(row("c1")) else {
                val there = all.filter { m -> m.getLong("n") <= last }
                val after = it.long("after"); val before = it.long("before")
                val part = when { after != null -> there.filter { m -> m.getLong("n") > after }.take(10); before != null -> there.filter { m -> m.getLong("n") < before }.takeLast(50); else -> there.takeLast(50) }
                page("c1", part, if (after != null) part.isNotEmpty() && part.last().getLong("n") < last else part.first().getLong("n") > 1)
            }
        }
        x.c.secret(true); x.look()
        assertEquals(50, x.c.messages().size); assertTrue(x.c.more())
        var done = 0
        x.c.older { done++ }; x.settle()
        assertEquals((1L..100L).toList(), x.c.messages().map { it.n }); assertFalse(x.c.more()); assertEquals(1, done)
        last = 120; x.look()
        assertEquals((1L..120L).toList(), x.c.messages().map { it.n })
    }

    @Test fun `the draft is there after the app was closed`() {
        val x = Chat { null }
        x.c.draft = "half a sen"; x.c.keep()
        assertEquals("half a sen", Chat(shelf = Memory(x.shelf.text)) { null }.c.draft)
    }

    @Test fun `nothing is sent before the secret that opens it again is stored`() {
        val x = Chat { saved(it) }
        val slow = ArrayList<() -> Unit>(); x.secrets.slow = slow
        x.send("one")
        assertEquals(0, x.calls.size); assertEquals(listOf("one" to "sending"), x.shown())
        slow.removeAt(0)(); x.settle()
        assertEquals(1, x.sent().size); assertEquals(0, slow.size)
        x.send("two")
        assertEquals("only the first time", 2, x.sent().size)
    }

    @Test fun `the user changes while the secret is stored, and it is not sent in the name of the next one`() {
        val x = Chat { saved(it) }
        val slow = ArrayList<() -> Unit>(); x.secrets.slow = slow
        x.send("one"); x.user = "u2"; x.c.reset()
        while (slow.isNotEmpty()) slow.removeAt(0)()
        x.settle()
        assertEquals(0, x.sent().size)
    }
}
