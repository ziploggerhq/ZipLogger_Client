package dev.ziplogger.chat

import dev.ziplogger.chat.platform.Kept
import dev.ziplogger.chat.platform.Seal
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.security.InvalidKeyException
import java.security.ProviderException

class KeptTest {
    private val paper = Paper()
    private val ring = KeyRing()
    private val timers = Timers()
    private val problems = ArrayList<Throwable>()
    private var told = 0

    /** As a start of the app: only the file and the key are from before. */
    private fun start(): Kept = Kept(paper, Seal(ring) {}, { it.run() }, timers) { problems.add(it) }.also { k -> k.load(); if (!k.settled) k.whenSettled { told++ } }
    private fun Kept.write(text: String) = write(JSONObject(text))
    private fun onPaper() = JSONObject(Seal(ring) {}.open(paper.bytes!!)!!)

    @Test fun `what is written is there after the next start, and cannot be read in the file`() {
        val k = start()
        assertTrue(k.settled); assertNull(k.read())
        k.write("{\"a\":\"word\"}")
        assertFalse(String(paper.bytes!!, Charsets.ISO_8859_1).contains("word"))
        assertEquals("word", start().read()!!.getString("a")); assertEquals(0, ring.deleted)
    }

    @Test fun `a key store that is busy keeps the key and the file, and the write is done later`() {
        val k = start(); k.write("{\"a\":1}")
        val before = paper.bytes!!
        ring.problem = ProviderException("busy")
        k.write("{\"a\":2}")
        assertEquals(0, ring.deleted); assertArrayEquals(before, paper.bytes)
        assertEquals(listOf(5_000L), timers.run()); assertEquals(listOf(10_000L), timers.waiting())
        // Something newer goes instead of it, not after it.
        k.write("{\"a\":3}"); assertEquals(1, timers.waiting().size)
        ring.problem = null; timers.run()
        assertEquals(3, onPaper().getInt("a")); assertEquals(listOf<Long>(), timers.waiting())
        assertEquals("said once", 1, problems.size)
    }

    @Test fun `what is written while an earlier one waits for its next try is tried at once`() {
        val k = start()
        ring.problem = ProviderException("busy")
        k.write("{\"a\":1}"); repeat(4) { timers.run() }
        assertEquals(listOf(80_000L), timers.waiting())
        ring.problem = null
        k.write("{\"a\":2}")
        assertEquals(2, onPaper().getInt("a")); assertEquals("nothing is left to try", listOf<Long>(), timers.waiting())
        // And the next trouble begins with a short wait again.
        ring.problem = ProviderException("busy"); k.write("{\"a\":3}")
        assertEquals(listOf(5_000L), timers.waiting()); assertEquals(2, problems.size)
    }

    @Test fun `what waits for its next try is tried once more before somebody else reads the file`() {
        val k = start()
        paper.problem = IOException()
        k.write("{\"a\":1}")
        paper.problem = null
        k.finish()
        assertEquals(1, start().read()!!.getInt("a"))
        val same = paper.bytes!!
        k.finish(); assertArrayEquals("nothing waited", same, paper.bytes)
    }

    @Test fun `what was said before the file could be read is put into it before somebody else reads it`() {
        start().write("{\"tokens\":[1],\"userHash\":\"old\"}")
        ring.problem = ProviderException()
        val k = start(); k.write("{\"userHash\":\"new\"}")
        val before = paper.bytes!!
        k.finish(); assertArrayEquals("still not readable", before, paper.bytes)
        ring.problem = null
        k.finish()
        start().read()!!.let { assertEquals("new", it.getString("userHash")); assertEquals("[1]", it.getJSONArray("tokens").toString()) }
    }

    @Test fun `busy for a moment is not even noticed`() {
        val k = start(); k.write("{\"a\":1}")
        ring.hiccups.add(ProviderException()); ring.hiccups.add(InvalidKeyException())
        k.write("{\"a\":2}")
        assertEquals(2, onPaper().getInt("a")); assertEquals(0, ring.deleted); assertEquals(0, problems.size)
    }

    @Test fun `a key that is never of any use is replaced, one that only seemed so is not`() {
        val k = start(); k.write("{\"a\":1}")
        // The last word is about the key, but the ones before were not.
        ring.hiccups.addAll(listOf(ProviderException(), InvalidKeyException(), InvalidKeyException(), InvalidKeyException()))
        k.write("{\"a\":2}"); assertEquals(0, ring.deleted)
        timers.run(); assertEquals(2, onPaper().getInt("a"))
        ring.hiccups.addAll(List(4) { InvalidKeyException() })
        k.write("{\"a\":3}"); assertEquals(1, ring.deleted)
        assertEquals(3, onPaper().getInt("a"))
    }

    @Test fun `whatever a key store throws, it stays in here`() {
        val k = start()
        ring.problem = NullPointerException()
        k.write("{\"a\":1}")
        assertEquals(1, problems.size); assertEquals(0, ring.deleted)
        ring.problem = null; timers.run(); assertEquals(1, onPaper().getInt("a"))
    }

    @Test fun `a full disk is no reason to forget`() {
        val k = start()
        paper.problem = IOException()
        k.write("{\"a\":1}"); assertEquals(1, k.read()!!.getInt("a"))
        var done = 0
        k.stored { done++ }; paper.problem = null; timers.run()
        assertEquals(1, done); assertEquals(1, onPaper().getInt("a"))
    }

    @Test fun `what cannot be read now is not written over, and what was said meanwhile is put into it`() {
        start().write("{\"tokens\":[1],\"userHash\":\"old\"}")
        val before = paper.bytes!!
        ring.problem = ProviderException()
        val k = start()
        assertFalse(k.settled); assertNull(k.read())
        k.write("{\"userHash\":null}")
        assertArrayEquals(before, paper.bytes)
        assertEquals(listOf(1_000L), timers.run()); assertArrayEquals(before, paper.bytes)
        ring.problem = null
        assertEquals(listOf(2_000L), timers.run()); timers.run()
        assertTrue(k.settled); assertEquals(1, told)
        for (o in listOf(k.read()!!, onPaper())) { assertEquals("[1]", o.getJSONArray("tokens").toString()); assertTrue(o.isNull("userHash")) }
        assertEquals(0, ring.deleted)
    }

    @Test fun `not readable for as long as it is tried, this start goes on without it and leaves it for the next`() {
        start().write("{\"a\":1}")
        val before = paper.bytes!!
        ring.problem = ProviderException()
        val k = start()
        assertEquals(listOf(1L, 2L, 4L, 8L, 15L, 0L).map { listOf(it * 1000) }, List(6) { timers.run() })
        assertTrue(k.settled); assertEquals(1, told)
        ring.problem = null
        k.write("{\"a\":2}")
        assertEquals(2, k.read()!!.getInt("a")); assertArrayEquals(before, paper.bytes); assertEquals(listOf<Long>(), timers.waiting())
        assertEquals(1, start().read()!!.getInt("a"))
    }

    @Test fun `a key that is said to be useless all that time was it, and there is a new start`() {
        start().write("{\"a\":1}")
        ring.problem = InvalidKeyException()
        val k = start()
        repeat(6) { timers.run() }
        assertTrue(k.settled); assertNull(k.read())
        ring.problem = null
        k.write("{\"a\":2}"); assertEquals(2, onPaper().getInt("a"))
    }

    @Test fun `the key is another one, or gone, or the file is no such file, and there is a new start at once`() {
        start().write("{\"a\":1}")
        val old = paper.bytes!!
        ring.make(); assertTrue(start().let { it.settled && it.read() == null })
        ring.delete(); assertTrue(start().let { it.settled && it.read() == null })
        paper.bytes = ByteArray(5); assertTrue(start().let { it.settled && it.read() == null })
        paper.bytes = old
        val k = start(); k.write("{\"a\":2}"); assertEquals(2, start().read()!!.getInt("a"))
        assertEquals(0, problems.size)
    }

    @Test fun `once no key is no proof that there is none`() {
        start().write("{\"a\":1}")
        val key = ring.key
        var asked = 0
        val forgetful = object : dev.ziplogger.chat.platform.Keys by ring { override fun get() = if (asked++ == 0) null else key }
        assertEquals("{\"a\":1}", Seal(forgetful) {}.open(paper.bytes!!))
    }
}
