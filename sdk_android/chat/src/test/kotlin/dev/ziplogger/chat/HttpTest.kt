package dev.ziplogger.chat

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.Scheduler
import dev.ziplogger.chat.platform.Http
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class HttpTest {
    private val main = Executors.newSingleThreadScheduledExecutor { Thread(it).apply { isDaemon = true } }
    private val scheduler = object : Scheduler { override fun later(ms: Long, task: () -> Unit): () -> Unit { val f = main.schedule(task, ms, TimeUnit.MILLISECONDS); return { f.cancel(false) } } }

    /** One request, answered with exactly this; null = never. */
    private fun ask(answer: String?, timeout: Int = 5000): Pair<Answer, String> {
        ServerSocket(0).use { server ->
            val request = CompletableFuture<String>()
            Thread {
                server.accept().use { s ->
                    val read = StringBuilder(); val b = ByteArray(4096)
                    while (!read.contains("\r\n\r\n{")) { val n = s.getInputStream().read(b); if (n < 0) break; read.append(String(b, 0, n)) }
                    request.complete(read.toString())
                    if (answer == null) Thread.sleep(4000) else try { s.getOutputStream().write(answer.toByteArray()); s.getOutputStream().flush() } catch (_: java.io.IOException) { /* it had read enough */ }
                }
            }.apply { isDaemon = true }.start()
            val got = CompletableFuture<Answer>()
            main.execute { Http("http://127.0.0.1:${server.localPort}", "zk_1", { Thread(it).start() }, scheduler, timeout, "Phone/1 Mobile").post("/engage/v1/bootstrap", JSONObject().put("a", 1)) { got.complete(it) } }
            return got.get(10, TimeUnit.SECONDS) to request.get(1, TimeUnit.SECONDS)
        }
    }
    private fun http(status: String, body: String, more: String = "") = "HTTP/1.1 $status\r\nContent-Length: ${body.length}\r\nConnection: close\r\n$more\r\n$body"

    @Test fun `a question and its answer`() {
        val (a, request) = ask(http("200 OK", """{"enabled":true}"""))
        assertTrue(a.data!!.getBoolean("enabled"))
        assertTrue(request.startsWith("POST /engage/v1/bootstrap HTTP/1.1")); assertTrue(request.contains("X-Api-Key: zk_1")); assertTrue(request.contains("User-Agent: Phone/1 Mobile\r\n")); assertTrue(request.contains("Content-Type: application/json")); assertTrue(request.endsWith("""{"a":1}"""))
    }

    @Test fun `no is no, and when to come back`() {
        ask(http("429 Too Many Requests", "{}", "Retry-After: 7\r\n")).first.let { assertEquals(429 to 7000L, it.status to it.retryAfterMs) }
        assertEquals(403, ask(http("403 Forbidden", """{"code":"module_disabled"}""")).first.status)
    }

    @Test fun `somebody else's answer is none, a page that is no JSON, a redirect, too much, half of it, silence`() {
        ask(http("200 OK", "<html>Welcome to the hotel</html>")).first.let { assertTrue(it.ok); assertNull(it.data) }
        assertEquals(0, ask(http("302 Found", "", "Location: https://elsewhere.example/\r\n")).first.status)
        assertEquals(0, ask(http("200 OK", """{"a":"${"x".repeat(2_100_000)}"}""")).first.status)
        // Java itself does not mind that some is missing; Android does. Either way there is nothing to read.
        assertNull(ask("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"a\":").first.data)
        assertEquals(0, ask(null, 400).first.status)
    }
}
