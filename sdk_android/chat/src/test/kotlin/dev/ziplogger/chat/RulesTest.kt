package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Email
import dev.ziplogger.chat.engine.Labels
import dev.ziplogger.chat.engine.Links
import dev.ziplogger.chat.engine.Look
import dev.ziplogger.chat.engine.Part
import dev.ziplogger.chat.engine.Times
import dev.ziplogger.chat.engine.asLiteral
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.Instant

class RulesTest {
    @Test fun `only addresses become links, without the full stop after them`() {
        assertEquals(listOf(Part("See "), Part("https://a.example/x?y=1", "https://a.example/x?y=1"), Part(".")), Links.inText("See https://a.example/x?y=1."))
        assertEquals(listOf(Part("("), Part("https://a.example/b", "https://a.example/b"), Part(")")), Links.inText("(https://a.example/b)"))
        assertEquals("https://en.example/Foo_(bar)", Links.inText("https://en.example/Foo_(bar)")[0].href)
        for (bad in listOf("javascript:alert(1)", "https://user:pw@a.example/", "https://a.example\\@b.example", "intent://x#Intent;end", "<b>x</b>", "http://", "https:///x", "file:///etc/passwd", "https://a b", "")) assertTrue(bad, Links.inText(bad).none { it.href != null })
        assertEquals(listOf(Part("https://a.example/", "https://a.example/"), Part("\u00a0x")), Links.inText("https://a.example/\u00a0x"))
        assertNull(Links.picture("http://a.example/x.png")); assertEquals("https://a.example/x.png", Links.picture("https://a.example/x.png"))
        assertNull(Links.safe("https://a.example/\nx")); assertNull(Links.safe("https://a.example/" + "x".repeat(2048)))
    }

    @Test fun `a long text without an end is read in no time`() {
        val t = System.nanoTime()
        Links.inText("https://" + "a.".repeat(2500)); Links.inText("http".repeat(1250)); Email.ok("a".repeat(320)); Email.ok("a@" + "a-".repeat(159))
        assertTrue((System.nanoTime() - t) / 1e6 < 500)
    }

    @Test fun `colours that are none are the defaults`() {
        val l = Look.of(JSONObject("""{"accentColor":"red","background":"#123","textColor":"#010203","radius":900,"theme":"auto"}"""), true)
        assertEquals(listOf(0xFF2563EB.toInt(), 0xFF1F2937.toInt(), 0xFF010203.toInt(), 48f, true), listOf(l.accent, l.background, l.text, l.radius, l.dark))
        assertEquals(Look.of(null, true), Look.of(JSONObject("""{"theme":"light","radius":"x"}"""), true))
        // As deeper() in message.js: white text, so towards black.
        assertEquals(0xFF1D4DB7.toInt(), Look.of(null, false).deeper)
    }

    @Test fun `times are read and written as java does`() {
        for (t in listOf("2026-12-26T10:00:00Z", "2024-02-29T23:59:59.999Z", "1970-01-01T00:00:00Z", "2000-03-01T00:00:00.1234567Z", "2100-01-01T00:00:01.5Z")) assertEquals(t, Instant.parse(t).toEpochMilli(), Times.parse(t))
        assertEquals(Times.parse("2026-12-26T10:00:00Z"), Times.parse("2026-12-26T12:30:00+02:30"))
        for (ms in listOf(0L, 1_800_000_000_123L, 951_782_400_000L, 4_107_542_399_999L, -1L)) assertEquals(ms, Instant.parse(Times.format(ms)).toEpochMilli())
        for (bad in listOf(null, "", "yesterday", "2026-13-01T00:00:00Z", "2026-12-26")) assertNull(Times.parse(bad))
    }

    @Test fun `emails as a browser takes them`() {
        for (good in listOf("a@b.co", "first.last+tag@sub.example.com", "a@localhost")) assertTrue(good, Email.ok(good))
        for (bad in listOf("a", "a@", "@b", "a b@c.d", "a@b..c", "a@-b.c")) assertFalse(bad, Email.ok(bad))
    }

    @Test fun `nothing in a message can end the script it is given to`() {
        val nasty = "</script><script>alert(1)</script>\u2028\u2029\"'`\\\n<!--"
        val s = JSONObject().put("t", nasty).asLiteral()
        for (c in listOf("<", ">", "\u2028", "\u2029", "\n")) assertFalse(s.contains(c))
        assertEquals(nasty, JSONObject(s).getString("t"))
    }

    @Test fun `the English is the browser's`() {
        val source = File("../../sdk_browser/engage.js").takeIf { it.exists() }?.readText() ?: return      // only this folder was checked out
        for ((k, v) in Labels.ENGLISH) assertTrue(k, source.contains("$k: '$v'"))
        assertEquals("Senden", Labels(mapOf("send" to "Senden"))["send"])
    }
}
