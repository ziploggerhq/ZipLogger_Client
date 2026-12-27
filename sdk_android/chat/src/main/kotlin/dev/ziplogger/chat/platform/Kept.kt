package dev.ziplogger.chat.platform

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.UserNotAuthenticatedException
import android.util.AtomicFile
import dev.ziplogger.chat.engine.Scheduler
import dev.ziplogger.chat.engine.Shelf
import dev.ziplogger.chat.engine.backoffMs
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the bytes of one document are. `read` answers null when there is nothing, and throws when there is something it cannot read. */
internal interface Place {
    fun read(): ByteArray?
    fun write(bytes: ByteArray)
}

internal class FilePlace(private val file: () -> File) : Place {
    override fun read(): ByteArray? {
        val f = AtomicFile(file())
        return try { f.readFully() } catch (e: FileNotFoundException) { if (f.baseFile.exists()) throw e; null }
    }

    override fun write(bytes: ByteArray) {
        val f = AtomicFile(file())
        val out = f.startWrite()
        try { out.write(bytes); f.finishWrite(out) } catch (e: IOException) { f.failWrite(out); throw e }
    }
}

/**
 * A document in a file of the app. It is read once, off the main thread, and written behind the caller's back in the order of the
 * calls; of several writes that wait, only the last one is done, and one that fails is tried again: with the next write, and
 * after a while. `disk` is the thread for the files, `main` the one of the callers.
 *
 * A sealed document that cannot be read now is tried again for half a minute, and never written over before it was read. When it
 * cannot be read at all, this process goes on with what it is told, and the next one tries again.
 */
internal class Kept(private val place: Place, private val seal: Seal?, private val disk: Executor, private val main: Scheduler, private val failed: (Throwable) -> Unit) : Shelf {
    @Volatile private var value: JSONObject? = null
    private val waiting = AtomicReference<String?>()
    private var writeFailures = 0           // on the disk thread, as the three below
    private var retry: (() -> Unit)? = null // takes back the one that waits for its time
    private var readFailures = 0
    private var keyIsUseless = true         // each time it could not be read, that was why
    @Volatile override var settled = true
        private set
    private var untouchable = false
    private val listeners = ArrayList<() -> Unit>()

    fun load() {
        try { value = fromPlace() } catch (e: Exception) {
            failed(e)
            if (seal == null) return
            settled = false
            loadLater(e)
        }
    }

    private fun fromPlace(): JSONObject? {
        val bytes = place.read() ?: return null
        val text = if (seal != null) seal.open(bytes) else String(bytes)
        return try { text?.let(::JSONObject) } catch (e: JSONException) { failed(e); null }
    }

    private fun loadLater(e: Exception) {
        keyIsUseless = keyIsUseless && e.isAboutKey()
        if (readFailures < READ_AGAIN_MS.size) main.later(READ_AGAIN_MS[readFailures++]) { disk.execute(::loadAgain) }
        else { val lost = keyIsUseless; main.later(0) { settle(null, !lost) } }
    }

    private fun loadAgain() {
        val found = try { fromPlace() } catch (e: Exception) { loadLater(e); return }
        main.later(0) { settle(found, false) }
    }

    private fun settle(found: JSONObject?, leaveAlone: Boolean) {
        val written = value
        // What was said meanwhile is newer, and everything else is as it was.
        if (found != null && written != null) for (k in found.keys()) if (!written.has(k)) written.put(k, found.get(k))
        if (written == null) value = found
        untouchable = leaveAlone
        settled = true
        if (written != null) put(written)
        val told = listeners.toList()
        listeners.clear()
        for (l in told) l()
    }

    override fun whenSettled(done: () -> Unit) { if (settled) done() else listeners.add(done) }

    override fun read(): JSONObject? = value

    override fun write(value: JSONObject) {
        this.value = value
        if (settled) put(value)
    }

    // Tried now also when an earlier one waits for its next try: whoever asks `stored` after this is told about this one.
    private fun put(value: JSONObject) { if (!untouchable) { waiting.set(value.toString()); disk.execute(::save) } }

    /** The last chance of a write that failed, or that waits until the file can be read, before somebody else reads the file. */
    fun finish() {
        val unread = if (settled) null else value
        disk.execute { if (unread != null) addTo(unread); save() }
    }

    private fun addTo(written: JSONObject) {
        val found = try { fromPlace() } catch (_: Exception) { return } // still not: the file stays as it is
        val all = JSONObject(written.toString())
        if (found != null) for (k in found.keys()) if (!all.has(k)) all.put(k, found.get(k))
        waiting.set(all.toString())
    }

    // Behind the writes that wait on the same thread.
    override fun stored(done: () -> Unit) { disk.execute { main.later(0, done) } }

    private fun save() {
        val text = waiting.getAndSet(null) ?: return
        try {
            place.write(if (seal != null) seal.close(text) else text.toByteArray())
            writeFailures = 0
            retry?.invoke()
            retry = null
        } catch (e: Exception) {
            if (writeFailures == 0) failed(e)
            waiting.compareAndSet(null, text)       // unless there is something newer
            if (retry == null) retry = main.later(backoffMs(++writeFailures)) { disk.execute { retry = null; save() } }
        }
    }

    private companion object { val READ_AGAIN_MS = longArrayOf(1_000, 2_000, 4_000, 8_000, 15_000) }
}

/** The key of one folder. */
internal interface Keys {
    /** Null when there is none. */
    fun get(): SecretKey?
    fun make(): SecretKey
    fun delete()
}

/** In the key store of this device, which it never leaves. */
internal class StoreKeys(private val alias: String) : Keys {
    // Asked for each time: one that was got while its service was away stays without it.
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun get(): SecretKey? = store().getKey(alias, null) as? SecretKey
    override fun delete() { store().deleteEntry(alias) }
    override fun make(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        generateKey()
    }
}

/** The key store itself says that this key is gone for good. */
private fun Throwable.saysKeyIsGone() = generateSequence(this) { it.cause }.any { it is KeyPermanentlyInvalidatedException }
/** The key is what is wrong. Some key stores say so too when they are only busy, so hearing it once proves nothing. */
private fun Throwable.isAboutKey() = (this is InvalidKeyException || this is UnrecoverableKeyException) && this !is UserNotAuthenticatedException

/** Encrypts. A key store can be busy, or not there yet after the phone started: that passes, and is no reason to give up a key. */
internal class Seal(private val keys: Keys, private val pause: (Long) -> Unit = { Thread.sleep(it) }) {
    /** Null when it can never be read: the key is another one after a restored backup, or the key store lost it. Throws when it cannot be read now. */
    fun open(bytes: ByteArray): String? {
        if (bytes.size <= IV) return null
        var problem: Exception? = null
        for (attempt in 0..1) {
            if (attempt > 0) pause(150)
            try {
                // Also what an old Android says when its key store does not answer, so it has to say it twice.
                val key = keys.get() ?: continue
                val cipher = Cipher.getInstance(ALGORITHM)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, IV))
                return String(cipher.doFinal(bytes, IV, bytes.size - IV))
            } catch (_: AEADBadTagException) { return null
            } catch (e: Exception) { if (e.saysKeyIsGone()) return null; problem = e }
        }
        if (problem != null) throw problem
        return null
    }

    /** Throws when it cannot be done now. The key is replaced only when it is of no use any more. */
    fun close(text: String): ByteArray {
        val pauses = PAUSES_MS.iterator()
        var keyIsUseless = true
        while (true) {
            try { return encrypt(text) } catch (e: Exception) {
                if (e.saysKeyIsGone()) break
                keyIsUseless = keyIsUseless && e.isAboutKey()
                if (!pauses.hasNext()) { if (keyIsUseless) break else throw e }
            }
            pause(pauses.next())
        }
        keys.delete()
        return encrypt(text)
    }

    private fun encrypt(text: String): ByteArray {
        val cipher = Cipher.getInstance(ALGORITHM)
        cipher.init(Cipher.ENCRYPT_MODE, keys.get() ?: keys.make())
        return cipher.iv + cipher.doFinal(text.toByteArray())
    }

    private companion object {
        const val ALGORITHM = "AES/GCM/NoPadding"
        const val IV = 12
        val PAUSES_MS = longArrayOf(20, 60, 120)
    }
}
