package dev.ziplogger.chat.ui

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.Shader
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.util.TypedValue
import android.view.View
import android.widget.TextView
import dev.ziplogger.chat.engine.Look
import kotlin.math.roundToInt

/** Sizes and colours. Everything is drawn from the workspace's look; nothing comes from the app's theme. */
internal class Style(context: Context, val look: Look) {
    private val metrics = context.resources.displayMetrics
    fun dp(v: Float): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, metrics).roundToInt()
    fun dp(v: Int): Int = dp(v.toFloat())

    val muted = alpha(look.text, 0.72f)
    val line = alpha(look.text, 0.18f)
    val soft = alpha(look.text, 0.10f)
    val error = if (look.dark) 0xFFFCA5A5.toInt() else 0xFFB91C1C.toInt()
    /** What somebody else wrote stands on this. */
    val bubble = 0x267F7F7F
    val bubbleRadius = dp(minOf(18f, look.radius * 1.4f)).toFloat()
    val fieldRadius = dp(minOf(20f, look.radius * 1.5f)).toFloat()
    val buttonRadius = dp(look.radius * 0.6f).toFloat()

    fun box(fill: Int, radius: Float, border: Int = 0) = GradientDrawable().apply { setColor(fill); cornerRadius = radius; if (border != 0) setStroke(maxOf(1, dp(1)), border) }
    fun pressable(content: Drawable?, touch: Int, radius: Float) = RippleDrawable(ColorStateList.valueOf(touch), content, box(Color.WHITE, radius))

    companion object {
        fun alpha(color: Int, a: Float) = (color and 0xFFFFFF) or ((255 * a).roundToInt() shl 24)
        fun isLight(c: Int) = Color.red(c) * 0.299 + Color.green(c) * 0.587 + Color.blue(c) * 0.114 > 150
    }
}

internal fun TextView.sp(size: Float) = setTextSize(TypedValue.COMPLEX_UNIT_SP, size)

/**
 * The header's gradient as `linear-gradient(135deg, …)` draws it. `top` is where the header itself starts, under the status bar; `band`,
 * when there is one, is where it ends and the background begins.
 */
internal class HeaderDrawable(private val look: Look, private val top: Int = 0, private val band: Int = -1) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rest = Paint().apply { color = look.background }

    override fun onBoundsChange(b: Rect) {
        val end = if (band >= 0) band else b.height()
        val half = (b.width() + end - top) / 2f
        paint.shader = LinearGradient(0f, top.toFloat(), half, top + half, look.accent, look.deeper, Shader.TileMode.CLAMP)
    }

    override fun draw(c: Canvas) {
        val b = bounds
        val end = if (band >= 0) minOf(band, b.height()) else b.height()
        c.drawRect(0f, 0f, b.width().toFloat(), end.toFloat(), paint)
        if (end < b.height()) c.drawRect(0f, end.toFloat(), b.width().toFloat(), b.height().toFloat(), rest)
    }

    override fun setAlpha(a: Int) { paint.alpha = a }
    override fun setColorFilter(f: ColorFilter?) { paint.colorFilter = f }
    @Deprecated("Asked for by Android before 10") override fun getOpacity() = PixelFormat.OPAQUE
}

/** The three drawings of the chat, on a grid of 24. */
internal class Icon(private val d: Path, color: Int, private val size: Int) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color; style = Paint.Style.STROKE; strokeWidth = 2f; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND }

    override fun draw(c: Canvas) {
        val s = minOf(bounds.width(), bounds.height()) / 24f
        c.save()
        c.translate(bounds.exactCenterX() - 12 * s, bounds.exactCenterY() - 12 * s)
        c.scale(s, s)
        if (isAutoMirrored && layoutDirection == View.LAYOUT_DIRECTION_RTL) c.scale(-1f, 1f, 12f, 12f)
        c.drawPath(d, paint)
        c.restore()
    }

    private var mirrored = false
    override fun setAutoMirrored(on: Boolean) { mirrored = on }
    override fun isAutoMirrored() = mirrored
    override fun getIntrinsicWidth() = size
    override fun getIntrinsicHeight() = size
    override fun setAlpha(a: Int) { paint.alpha = a }
    override fun setColorFilter(f: ColorFilter?) { paint.colorFilter = f }
    @Deprecated("Asked for by Android before 10") override fun getOpacity() = PixelFormat.TRANSLUCENT

    companion object {
        fun send(color: Int, size: Int) = Icon(Path().apply { moveTo(12f, 19f); lineTo(12f, 5f); moveTo(5f, 12f); lineTo(12f, 5f); lineTo(19f, 12f) }, color, size)
        fun back(color: Int, size: Int) = Icon(Path().apply { moveTo(15f, 5f); lineTo(8f, 12f); lineTo(15f, 19f) }, color, size).apply { isAutoMirrored = true }
        fun close(color: Int, size: Int) = Icon(Path().apply { moveTo(6f, 6f); lineTo(18f, 18f); moveTo(18f, 6f); lineTo(6f, 18f) }, color, size)
    }
}

internal val NOTHING = ColorDrawable(Color.TRANSPARENT)
