package dev.ziplogger.chat.ui

import android.os.Bundle
import android.view.View

/** What is not the same for the two looks. The activity around it has the window, and the engine has everything else. */
internal interface Panel {
    val view: View
    /** The conversation that is on the screen; null for the list and for a new one. */
    val seeing: String?
    /** Whether the device's back button goes to the list, and not out of the chat. */
    val canGoBack: Boolean
    fun goBack()
    fun changed()
    fun insets(left: Int, top: Int, right: Int, bottom: Int)
    fun save(to: Bundle)
    fun destroy()
}

/** What a panel asks of the activity. */
internal interface Host {
    fun link(url: String)
    fun closePressed()
    /** `seeing` or `canGoBack` is another one now. */
    fun moved()
}
