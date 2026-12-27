package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.ChatView
import dev.ziplogger.chat.engine.Engine
import dev.ziplogger.chat.engine.Message
import dev.ziplogger.chat.engine.Setup
import dev.ziplogger.chat.engine.Shelf
import dev.ziplogger.chat.engine.Shelves
import dev.ziplogger.chat.engine.go
import dev.ziplogger.chat.platform.Kept
import dev.ziplogger.chat.platform.Seal
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.ProviderException

private class Phone {
    val state = Memory(); val answer = Memory(); val chat = Memory(); val secrets = Memory()
}

private class App(val phone: Phone = Phone(), key: String = "zk_1", foreground: Boolean = true, secrets: Shelf = phone.secrets, val handle: (Call) -> Answer? = { standard(it) }) {
    var now = 1_800_000_000_000L
    val timers = Timers()
    val wire = Wire(handle)
    val told = ArrayList<Any>()
    val warned = ArrayList<String>()
    val problems = ArrayList<Throwable>()
    private var n = 0
    val e = Engine(Setup(key, "https://x.test", "1.2.3"), Shelves(phone.state, phone.answer, phone.chat, secrets), { path, body, done -> go({ throw it }) { done(wire.post(path, body)) } }, timers,
        { "id-${phone.hashCode()}-${key}-${(++n)}-abcdefghijkl".filter { it.isLetterOrDigit() || it == '-' } }, { now }, { "en-GB" }, { "UTC" }, { warned.add(it) }, { problems.add(it) }, { told.add(it) }, { told.add(it) })
    init { e.start(foreground) }
    /** Lets what is due soon happen: starting, signing in, the first look. */
    fun run(times: Int = 4) { repeat(times) { timers.run(); wire.settle() } }
    fun paths() = wire.paths()
    fun of(path: String) = wire.calls.filter { it.path == path }
}

private fun bootstrap(verified: Boolean = false, enabled: Boolean = true, look: String? = null, ask: Boolean = false) = ok(JSONObject().put("enabled", enabled).put("ttlSeconds", 300).put("theme", JSONObject().put("accentColor", "#aa0000"))
    .put("identity", JSONObject().put("verified", verified)).put("chat", JSONObject().put("title", "Help").put("askEmail", ask).also { if (look != null) it.put("appLook", look) }))
private fun standard(c: Call): Answer = when (c.path) { "bootstrap" -> bootstrap(); "messages" -> saved(c); "conversations" -> list(); "thread" -> page(c.text("conversation")!!); else -> ok(JSONObject()) }

private class Panel(val app: App) : ChatView {
    override var seeing: String? = null
    override var visible = true
    var draws = 0; var opens = 0; var closed = false; val said = ArrayList<String>()
    override fun changed() { draws++; seeing = app.e.current() }
    override fun opened() { opens++; changed() }
    override fun arrived(answers: List<Message>) { said.addAll(answers.map { it.text }) }
    override fun close() { closed = true }
}

class EngineTest {
    @Test fun `the start asks for one thing, and nothing more before somebody wrote`() {
        val a = App()
        assertFalse(a.e.available); assertFalse(a.e.open(null, null))
        a.run()
        assertEquals(listOf("bootstrap"), a.paths())
        val b = a.wire.calls[0].body
        assertEquals(listOf("android", "1.2.3", "en-GB", "UTC", false), listOf(b.getString("platform"), b.getString("appVersion"), b.getString("language"), b.getString("timeZone"), b.has("userId")))
        assertTrue(a.e.available); assertEquals(listOf<Any>(true), a.told)
        assertTrue(a.e.open("Hello", null)); assertEquals("Hello", a.e.draft())
    }

    @Test fun `who said who it is at the last start is the same person at the next, and saying it again costs nothing`() {
        val a = App()
        a.e.identify("dana", "ab12", JSONObject().put("name", "Dana")); a.run()
        assertEquals(1, a.of("bootstrap").size)
        val first = a.wire.calls[0].body
        assertEquals(listOf("dana", "ab12", "Dana"), listOf(first.getString("userId"), first.getString("userHash"), first.getJSONObject("traits").getString("name")))
        val b = App(a.phone)
        b.e.identify("dana", "ab12", JSONObject().put("name", "Dana")); b.run()
        assertEquals(1, b.of("bootstrap").size)
        assertEquals("dana" to first.getString("anonymousId"), b.wire.calls[0].text("userId") to b.wire.calls[0].text("anonymousId"))
        assertFalse(a.phone.state.text!!.contains("ab12"))      // the signature is with the secrets
        assertFalse(a.phone.answer.text!!.contains("dana"))
    }

    @Test fun `offline, the last answer is still there, but not for another key`() {
        val a = App(); a.run()
        val b = App(a.phone) { Answer(0) }
        assertTrue(b.e.available); assertTrue(b.e.open(null, null)); assertEquals("#aa0000", b.e.theme!!.getString("accentColor"))
        b.timers.run(); b.wire.settle()
        assertTrue(b.timers.waiting().contains(5000L))
        assertFalse(App(a.phone, "zk_2") { Answer(0) }.e.available)
    }

    @Test fun `switched off, an open chat closes, and it is not asked for every few seconds`() {
        var on = true
        val a = App { if (it.path == "bootstrap") bootstrap(enabled = on) else standard(it) }
        a.run(); val p = Panel(a); a.e.view = p
        a.e.send("hi", null); a.run(1)
        on = false; a.now += 301_000; a.e.foreground(false); a.e.foreground(true); a.run(1)
        assertTrue(p.closed); assertFalse(a.e.available); assertFalse(a.e.open(null, null)); assertEquals(false, a.told.last())
        val calls = a.wire.calls.size; a.run(); assertEquals(calls, a.wire.calls.size)
    }

    @Test fun `in the background nothing is asked, and coming back asks when the answer is old`() {
        val a = App(foreground = false)
        a.run(); assertEquals(0, a.wire.calls.size)
        a.e.foreground(true); a.run(); assertEquals(listOf("bootstrap"), a.paths())
        a.now += 100_000; a.e.foreground(false); a.e.foreground(true); a.run(); assertEquals(1, a.wire.calls.size)
        a.now += 300_000; a.e.foreground(false); a.e.foreground(true); a.run(); assertEquals(2, a.wire.calls.size)
    }

    @Test fun `a refused key is asked about again after fifteen minutes`() {
        val a = App { Answer(401) }
        a.timers.run(); a.wire.settle()
        assertEquals(listOf(900_000L), a.timers.waiting())
    }

    @Test fun `somebody signs in while the first question is on its way, the answer for nobody is not theirs`() {
        var n = 0
        val a = App { if (it.path == "bootstrap" && ++n == 1) null else if (it.path == "bootstrap") bootstrap(verified = true) else standard(it) }
        a.timers.run()
        a.e.identify("dana", "ab", JSONObject())
        a.wire.free(bootstrap(enabled = false)); a.run()
        assertTrue(a.e.available)
        assertEquals(listOf(null, "dana"), a.of("bootstrap").map { it.text("userId") })
        // Signed and accepted: there can be conversations from another phone.
        assertTrue(a.of("conversations").isNotEmpty())
    }

    @Test fun `signing out leaves nothing, on the screen or on the phone`() {
        val a = App(); a.e.identify("dana", null, JSONObject().put("name", "Dana")); a.run()
        val p = Panel(a); a.e.view = p
        a.e.send("my secret question", null); a.run()
        a.e.keepDraft("and another")
        val token = a.of("messages")[0].text("token")
        a.e.logout()
        assertEquals(listOf(0, 0, "", null), listOf(a.e.messages().size, a.e.list().size, a.e.draft(), a.e.current()))
        for (s in listOf(a.phone.state, a.phone.chat, a.phone.answer)) for (word in listOf("dana", "Dana", "question", "another")) assertFalse(word, s.text!!.contains(word))
        a.e.send("somebody else", null); a.run()
        val next = a.of("messages").last()
        assertNull(next.text("userId")); assertNotEquals(token, next.text("token"))
        // Signed in again, they have their own back.
        a.e.identify("dana", null, JSONObject()); a.run()
        assertEquals(token, a.of("conversations").last().text("token"))
    }

    @Test fun `the email is asked of somebody without a name, with the first message only, and only a real one is sent`() {
        val a = App { if (it.path == "bootstrap") bootstrap(ask = true) else standard(it) }
        a.run()
        assertTrue(a.e.wantsEmail())
        a.e.send("hi", "not an email"); assertFalse(a.e.wantsEmail()); a.run(1)
        assertNull(a.of("messages")[0].text("email"))
        a.e.begin(); a.e.send("hi", " a@b.co "); a.run(1)
        assertEquals("a@b.co", a.of("messages")[1].text("email"))
        a.e.identify("dana", null, JSONObject()); a.e.begin(); assertFalse(a.e.wantsEmail())
    }

    @Test fun `a new answer is announced while it is read`() {
        val messages = arrayListOf(message(1, "m1", "visitor", "x"))
        val a = App { if (it.path == "thread") page(it.text("conversation")!!, messages.filter { m -> m.getLong("n") > (it.long("after") ?: 0) }) else if (it.path == "conversations") list(row("c1")) else if (it.path == "bootstrap") bootstrap(verified = true) else standard(it) }
        a.run(); val p = Panel(a); a.e.view = p; a.e.open(null, "c1"); a.run(2)
        assertEquals(1, a.e.messages().size)
        messages.add(message(2, "m2", "team", "We are on it")); a.run(1)
        assertEquals(listOf("We are on it"), p.said)
    }

    @Test fun `what is announced is the new answer, also when the list knew of it first, and only while that conversation is on the screen`() {
        val messages = arrayListOf(message(1, "m1", "team", "old"))
        val a = App { if (it.path == "thread") page("c1", messages.filter { m -> m.getLong("n") > (it.long("after") ?: 0) }) else if (it.path == "conversations") list(row("c1", if (messages.size > 1) 1 else 0)) else if (it.path == "bootstrap") bootstrap(verified = true) else standard(it) }
        a.run(); val p = Panel(a); a.e.view = p; a.e.open(null, "c1"); a.run(2)
        assertEquals(listOf<String>(), p.said)
        messages.add(message(2, "m2", "team", "new")); a.now += 31_000; a.run(1)
        assertEquals(listOf("new"), p.said)
        p.visible = false
        messages.add(message(3, "m3", "team", "nobody looks")); a.now += 31_000; a.run(1)
        assertEquals(listOf("new"), p.said)
    }

    @Test fun `opened from outside, the panel hears of it as that, and one that is made later can tell`() {
        val a = App(); assertFalse(a.e.open(null, "c1")); assertEquals(0, a.e.openVersion)
        a.run(); assertTrue(a.e.open(null, "c1")); assertEquals(1, a.e.openVersion)
        val p = Panel(a); a.e.view = p
        a.e.open("Hello", null); assertEquals(listOf(1, 2), listOf(p.opens, a.e.openVersion))
        a.e.begin(); assertEquals(listOf(1, 2), listOf(p.opens, a.e.openVersion))
    }

    // ---- secrets that cannot be read at the start ------------------------------------------------------------------------------

    /** Dana wrote before, and now the phone starts with a key store that is not there yet. */
    private class Late {
        val a = App()
        val token: String
        val ring = KeyRing()
        val disk = Timers()
        val paper: Paper
        val kept: Kept
        init {
            a.e.identify("dana", "ab12", JSONObject()); a.run(); a.e.send("hi", null); a.run()
            token = a.of("messages")[0].text("token")!!
            paper = Paper(Seal(ring).close(a.phone.secrets.text!!))
            ring.problem = ProviderException()
            kept = Kept(paper, Seal(ring) {}, { it.run() }, disk) {}
            kept.load()
        }
        val b = App(a.phone, secrets = kept)
        fun readable() { ring.problem = null; disk.run(); disk.run(); b.run() }
        fun stored() = JSONObject(Seal(ring).open(paper.bytes!!)!!)
    }

    @Test fun `nothing is asked in the user's name before the secrets are there, and then everything with the old ones`() {
        val l = Late()
        l.b.e.setPushToken("t"); l.b.e.send("again", null); l.b.run()
        assertEquals(listOf<String>(), l.b.paths())
        l.readable()
        assertEquals("ab12", l.b.of("bootstrap")[0].text("userHash"))
        assertEquals(listOf("again" to l.token), l.b.of("messages").map { it.text("message") to it.text("token") })
        assertEquals(listOf<String?>(l.token), l.b.of("subscriptions").map { it.text("chatToken") })
        assertEquals(0, l.b.problems.size)
    }

    @Test fun `somebody else signs in before the secrets are there, and gets nothing of the one before`() {
        val l = Late()
        l.b.e.identify("gil", null, JSONObject()); l.readable()
        assertEquals("gil" to null, l.b.of("bootstrap")[0].let { it.text("userId") to it.text("userHash") })
        l.b.e.send("mine", null); l.disk.run(); l.b.run()       // stored first, then sent
        assertNotEquals(l.token, l.b.of("messages")[0].text("token"))
        // And Dana's are still there for her.
        assertTrue(l.stored().getJSONArray("tokens").toString().contains(l.token)); assertFalse(l.stored().toString().contains("ab12"))
    }

    @Test fun `who it is was said again with a signature before the secrets are there, and the old secret stays`() {
        val l = Late()
        l.b.e.identify("dana", "cd34", JSONObject()); l.readable()
        assertEquals("cd34", l.b.of("bootstrap")[0].text("userHash"))
        assertEquals("cd34", l.stored().getString("userHash")); assertTrue(l.stored().getJSONArray("tokens").toString().contains(l.token))
    }

    @Test fun `what the workspace chose for apps`() {
        for ((given, web) in listOf(null to false, "native" to false, "web" to true, "holographic" to false)) { val a = App { bootstrap(look = given) }; a.run(); assertEquals(web, a.e.wantsWeb) }
    }

    // ---- push ----------------------------------------------------------------------------------------------------------------

    @Test fun `a device is registered with the secret, once there is one, and never with more than that`() {
        val a = App(); a.run()
        a.e.setPushToken("tok:1"); a.wire.settle()
        assertEquals(1, a.of("subscriptions").size)
        a.wire.calls.last().let { assertEquals("tok:1", it.text("endpoint")); assertNull(it.text("chatToken")); assertEquals("en-GB", it.text("language")) }
        a.e.send("hi", null); a.run(1)
        assertEquals(a.of("messages")[0].text("token"), a.of("subscriptions").last().text("chatToken"))
        assertEquals(2, a.of("subscriptions").size)
        a.e.setPushToken("tok:1"); a.wire.settle()
        assertEquals(2, a.of("subscriptions").size)
    }

    @Test fun `without a usable last answer the device is registered with the stored secret all the same`() {
        val a = App(); a.run(); a.e.setPushToken("t"); a.e.send("hi", null); a.run()
        val token = a.of("messages")[0].text("token")
        a.phone.answer.text = null
        val b = App(a.phone); b.wire.settle()
        assertEquals(listOf(token), b.of("subscriptions").map { it.text("chatToken") })
        b.run(); assertEquals(1, b.of("subscriptions").size)
    }

    @Test fun `the chat appears after the start, and the device is registered with the secret it brings`() {
        val a = App(); a.run(); a.e.setPushToken("t"); a.e.send("hi", null); a.run()
        val token = a.of("messages")[0].text("token")
        a.phone.answer.text = null
        // The secret is still nobody's: only the chat hands it to who signed in.
        val b = App(a.phone); b.e.identify("dana", null, JSONObject()); b.wire.settle()
        assertNull(b.of("subscriptions").last().text("chatToken"))
        b.run()
        assertEquals("dana" to token, b.of("subscriptions").last().let { it.text("userId") to it.text("chatToken") })
    }

    @Test fun `signed out without a connection, the device is taken off when there is one again, without anybody opening the app`() {
        var up = true
        val a = App { if (up) standard(it) else Answer(0) }
        a.e.identify("dana", null, JSONObject()); a.e.setPushToken("t"); a.run()
        up = false; a.e.logout(); a.run(); a.e.foreground(false)
        val from = a.wire.calls.size
        up = true; a.run()
        assertEquals(listOf("unsubscribe", "subscriptions"), a.paths().drop(from))
    }

    @Test fun `after signing out the device is taken off first, and then registered for nobody`() {
        val a = App(); a.e.identify("dana", "ab", JSONObject()); a.e.setPushToken("t"); a.e.send("x", null); a.run(); a.e.send("hi", null); a.run()
        val from = a.wire.calls.size
        a.e.logout(); a.run()
        val push = a.wire.calls.drop(from).filter { it.path == "unsubscribe" || it.path == "subscriptions" }
        assertEquals(listOf("unsubscribe", "subscriptions"), push.map { it.path })
        assertNull(push[1].text("userId")); assertNull(push[1].text("chatToken")); assertNull(push[1].text("userHash"))
    }

    @Test fun `signed out without a connection, the next start still takes the device off`() {
        var up = true
        val a = App { if (up) standard(it) else Answer(0) }
        a.e.identify("dana", null, JSONObject()); a.e.setPushToken("t"); a.run()
        up = false; a.e.logout(); a.run()
        assertTrue(a.of("unsubscribe").size >= 3)
        val b = App(a.phone, foreground = false); b.wire.settle()
        assertEquals(listOf("unsubscribe", "subscriptions"), b.paths())
        assertEquals(0, a.problems.size + b.problems.size)
    }

    @Test fun `a workspace without push is not asked again before the next start`() {
        val a = App { if (it.path == "subscriptions") Answer(403) else standard(it) }
        a.e.setPushToken("t"); a.run(); a.e.identify("dana", null, JSONObject()); a.run()
        assertEquals(1, a.of("subscriptions").size)
        a.e.setPushToken(null); a.run(); assertEquals(1, a.of("unsubscribe").size)
    }
}
