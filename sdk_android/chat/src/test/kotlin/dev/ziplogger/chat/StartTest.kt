package dev.ziplogger.chat

import android.app.Application
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class StartTest {
    private class App(private val folder: File) : Application() { override fun getNoBackupFilesDir() = folder }

    /** Android's classes do nothing here, so the engine is only made when it is asked for, as while the phone is locked. */
    private fun engine() = ZipLoggerChat.runtime!!.engine()!!

    @Test fun `what waits for the engine is done by the one of the last start`() {
        val folder = Files.createTempDirectory("chat").toFile()
        try {
            val app = App(folder)
            fun start(title: String) = ZipLoggerChat.start(app, "zk_test", ZipLoggerChatOptions().apply { labels = mapOf("chat" to title) })
            start("one"); ZipLoggerChat.identify("dana"); start("two"); start("three")
            assertTrue(engine().signedIn)
            start("four"); assertFalse("it is done once", engine().signedIn)
            ZipLoggerChat.identify("gil"); start("five"); ZipLoggerChat.identify("dana"); ZipLoggerChat.logout(); start("six")
            assertFalse("in the order of the calls", engine().signedIn)
        } finally { folder.deleteRecursively() }
    }
}
