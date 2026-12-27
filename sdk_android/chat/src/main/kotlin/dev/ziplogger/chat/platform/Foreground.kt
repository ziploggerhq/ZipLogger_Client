package dev.ziplogger.chat.platform

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.os.Bundle
import dev.ziplogger.chat.engine.Scheduler

/** Whether the user has the app in front of them. */
internal class Foreground(private val app: Application, private val scheduler: Scheduler, private val changed: (Boolean) -> Unit) : Application.ActivityLifecycleCallbacks {
    private val started = HashSet<Int>()
    private var leaving: (() -> Unit)? = null
    private var checking: (() -> Unit)? = null
    var now = false
        private set

    fun start() {
        // Started from an activity that is already there: nobody tells about that one any more.
        now = inFront(false)
        app.registerActivityLifecycleCallbacks(this)
        if (now) checkSoon()
    }

    fun stop() { leaving?.invoke(); checked(); app.unregisterActivityLifecycleCallbacks(this) }

    /** What Android thinks of this process. It says the same when the app in front only uses a provider or a service of this one: `itself` leaves that out. */
    private fun inFront(itself: Boolean): Boolean {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        return state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND && (!itself || state.importanceReasonCode == ActivityManager.RunningAppProcessInfo.REASON_UNKNOWN)
    }

    /** As long as no activity was heard of, nobody would tell that the app is not in front any more, or never was. */
    private fun checkSoon() { checking = scheduler.later(5_000) { if (inFront(true)) checkSoon() else set(false) } }
    private fun checked() { checking?.invoke(); checking = null }

    private fun set(on: Boolean) { if (now != on) { now = on; changed(on) } }

    override fun onActivityStarted(activity: Activity) {
        checked()
        started.add(System.identityHashCode(activity))
        leaving?.invoke()
        leaving = null
        set(true)
    }

    override fun onActivityStopped(activity: Activity) {
        checked()
        started.remove(System.identityHashCode(activity))
        // One screen that is made again (a rotation) is not the app going away.
        if (started.isEmpty()) { leaving?.invoke(); leaving = scheduler.later(700) { if (started.isEmpty()) set(false) } }
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) {}
    override fun onActivityResumed(activity: Activity) { checked() }
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
}
