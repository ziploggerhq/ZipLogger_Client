package dev.ziplogger.chat.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.os.Handler
import android.os.Looper
import dev.ziplogger.chat.ZipLoggerChat
import dev.ziplogger.chat.platform.readUpTo
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executor

/** The team's picture: https only, at most 2 MB, made as small as it is shown, and kept while the app runs. */
internal object Avatar {
    private const val MAX = 2 * 1024 * 1024
    private val main = Handler(Looper.getMainLooper())
    private var kept: Pair<String, Bitmap>? = null

    /** `done` is called on the main thread, and only when there is a picture: without one, the letter stays. */
    fun load(url: String, size: Int, executor: Executor, done: (Bitmap) -> Unit) {
        val key = "$size $url"
        kept?.takeIf { it.first == key }?.let { done(it.second); return }
        executor.execute {
            val b = try { round(decode(fetch(url), size) ?: return@execute, size) } catch (e: IOException) { return@execute } catch (e: RuntimeException) { ZipLoggerChat.report(e); return@execute }
            main.post { kept = key to b; done(b) }
        }
    }

    private fun fetch(address: String): ByteArray {
        var url = URL(address)
        // By hand, because what follows has to be https too.
        for (hop in 0..3) {
            if (url.protocol != "https") throw IOException("Not https")
            val c = url.openConnection() as HttpURLConnection
            try {
                c.connectTimeout = 15_000
                c.readTimeout = 15_000
                c.instanceFollowRedirects = false
                val status = c.responseCode
                if (status in 300..399) { url = URL(url, c.getHeaderField("Location") ?: throw IOException("Nowhere to go")); continue }
                if (status != 200) throw IOException("Status $status")
                return c.inputStream.use { it.readUpTo(MAX) }
            } finally { c.disconnect() }
        }
        throw IOException("Too many redirects")
    }

    private fun decode(bytes: ByteArray, size: Int): Bitmap? {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        // A small file can be a very large picture.
        if (o.outWidth <= 0 || o.outHeight <= 0 || o.outWidth.toLong() * o.outHeight > 100_000_000) return null
        o.inJustDecodeBounds = false
        o.inSampleSize = 1
        while (minOf(o.outWidth, o.outHeight) / (o.inSampleSize * 2) >= size) o.inSampleSize *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
    }

    /** A circle, filled as `object-fit: cover` does. */
    private fun round(b: Bitmap, size: Int): Bitmap {
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val s = size / minOf(b.width, b.height).toFloat()
        val m = Matrix().apply { setScale(s, s); postTranslate((size - b.width * s) / 2, (size - b.height * s) / 2) }
        val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { shader = BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply { setLocalMatrix(m) } }
        Canvas(out).drawCircle(size / 2f, size / 2f, size / 2f, p)
        return out
    }
}
