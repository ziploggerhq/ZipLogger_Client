package dev.ziplogger.chat.platform

import dev.ziplogger.chat.engine.Answer
import dev.ziplogger.chat.engine.Scheduler
import dev.ziplogger.chat.engine.Transport
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executor

internal class TooLarge : IOException("The answer is too large")

/** Everything in it, or an exception when it is more than `limit`. */
internal fun InputStream.readUpTo(limit: Int): ByteArray {
    val out = ByteArrayOutputStream()
    val buffer = ByteArray(16 * 1024)
    while (true) {
        val n = read(buffer)
        if (n < 0) return out.toByteArray()
        if (out.size() + n > limit) throw TooLarge()
        out.write(buffer, 0, n)
    }
}

/** JSON to ZipLogger and back, with what Android has. `scheduler` is the thread that asks and gets the answer. */
internal class Http(
    private val endpoint: String,
    private val apiKey: String,
    private val executor: Executor,
    private val scheduler: Scheduler,
    private val timeoutMs: Int = 20_000,
    private val agent: String? = null,
    private val unreachable: (Exception) -> Unit = {},
) : Transport {
    override fun post(path: String, body: JSONObject, done: (Answer) -> Unit) {
        val text = body.toString()
        val call = Call()
        var open = true
        var cancel = {}
        fun finish(a: Answer) { if (open) { open = false; cancel(); done(a) } }
        // Its own timeouts are for each step (one address, one read), and looking up a name has none.
        cancel = scheduler.later(timeoutMs.toLong()) { call.abort(); finish(Answer(0)) }
        executor.execute {
            val a = call.run(path, text)
            scheduler.later(0) { finish(a) }
        }
    }

    private inner class Call {
        @Volatile private var connection: HttpURLConnection? = null
        @Volatile private var aborted = false

        fun abort() {
            aborted = true
            val c = connection ?: return
            // Closing a secure connection writes to it, which Android does not allow on the main thread.
            Thread({ try { c.disconnect() } catch (_: Exception) { /* it is gone either way */ } }, "ziplogger-abort").start()
        }

        fun run(path: String, text: String): Answer {
            try {
                if (aborted) return Answer(0)
                val bytes = text.toByteArray()
                val c = URL(endpoint + path).openConnection() as HttpURLConnection
                connection = c
                c.requestMethod = "POST"
                c.connectTimeout = timeoutMs
                c.readTimeout = timeoutMs
                c.instanceFollowRedirects = false
                c.useCaches = false
                c.doOutput = true
                c.setFixedLengthStreamingMode(bytes.size)
                c.setRequestProperty("Content-Type", "application/json")
                c.setRequestProperty("Accept", "application/json")
                c.setRequestProperty("X-Api-Key", apiKey)
                if (agent != null) c.setRequestProperty("User-Agent", agent)
                c.outputStream.use { it.write(bytes) }
                val status = c.responseCode
                val wait = (c.getHeaderField("Retry-After")?.trim()?.toLongOrNull() ?: 0).coerceIn(0, 3600) * 1000
                // ZipLogger never sends one somewhere else. The sign-in page of a wireless network does.
                if (status in 300..399) { c.disconnect(); return Answer(0) }
                if (status !in 200..299) { c.errorStream?.use { it.readUpTo(MAX_ANSWER) }; return Answer(status, null, wait) }
                val answer = c.inputStream.use { it.readUpTo(MAX_ANSWER) }
                return Answer(status, try { JSONObject(String(answer)) } catch (_: JSONException) { null })
            } catch (e: Exception) {
                connection?.disconnect()
                if (!aborted) unreachable(e)
                return Answer(0)
            }
        }
    }

    private companion object { const val MAX_ANSWER = 2 * 1024 * 1024 }
}
