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
    var now = false
        private set

    fun start() {
        // Started from an activity that is already there: nobody tells about that one any more.
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        now = state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
        app.registerActivityLifecycleCallbacks(this)
    }

    fun stop() { leaving?.invoke(); app.unregisterActivityLifecycleCallbacks(this) }

    private fun set(on: Boolean) { if (now != on) { now = on; changed(on) } }

    override fun onActivityStarted(activity: Activity) {
        started.add(System.identityHashCode(activity))
        leaving?.invoke()
        leaving = null
        set(true)
    }

    override fun onActivityStopped(activity: Activity) {
        started.remove(System.identityHashCode(activity))
        // One screen that is made again (a rotation) is not the app going away.
        if (started.isEmpty()) { leaving?.invoke(); leaving = scheduler.later(700) { if (started.isEmpty()) set(false) } }
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
}
