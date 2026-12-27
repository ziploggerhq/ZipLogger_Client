package dev.ziplogger.chat.platform

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import dev.ziplogger.chat.engine.Shelf
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * A document in a file of the app. It is read once, off the main thread, and written behind the caller's back in the order of the
 * calls; of several writes that wait, only the last one is done.
 */
internal class Kept(private val file: () -> File, private val seal: Seal?, private val disk: Executor, private val back: (() -> Unit) -> Unit, private val failed: (Throwable) -> Unit) : Shelf {
    @Volatile private var value: JSONObject? = null
    private val waiting = AtomicReference<String?>()

    fun load() {
        try {
            val bytes = AtomicFile(file()).takeIf { it.baseFile.exists() }?.readFully() ?: return
            val text = if (seal != null) seal.open(bytes) else String(bytes)
            value = text?.let(::JSONObject)
        } catch (e: IOException) { failed(e) } catch (e: JSONException) { failed(e) }
    }

    override fun read(): JSONObject? = value

    override fun write(value: JSONObject) {
        this.value = value
        if (waiting.getAndSet(value.toString()) == null) disk.execute(::save)
    }

    // Behind the writes that wait on the same thread.
    override fun stored(done: () -> Unit) { disk.execute { back(done) } }

    private fun save() {
        val text = waiting.getAndSet(null) ?: return
        try {
            val bytes = if (seal != null) seal.close(text) else text.toByteArray()
            val f = AtomicFile(file())
            val out = f.startWrite()
            try { out.write(bytes); f.finishWrite(out) } catch (e: IOException) { f.failWrite(out); throw e }
        } catch (e: IOException) { failed(e) } catch (e: GeneralSecurityException) { failed(e) } catch (e: ProviderException) { failed(e) }
    }
}

/** Encrypts with a key that never leaves this device's key store. */
internal class Seal(private val alias: String = "dev.ziplogger.chat") {
    private val store: KeyStore by lazy { KeyStore.getInstance("AndroidKeyStore").apply { load(null) } }

    /** Null when it cannot be read any more: the key is another one after a restored backup, or the key store lost it. Then there is a new start. */
    fun open(bytes: ByteArray): String? {
        for (attempt in 0..1) {
            try {
                val key = store.getKey(alias, null) as? SecretKey ?: return null
                val cipher = Cipher.getInstance(ALGORITHM)
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, IV))
                return String(cipher.doFinal(bytes, IV, bytes.size - IV))
            } catch (_: GeneralSecurityException) { /* some key stores are busy for a moment after the phone started */
            } catch (_: ProviderException) {
            } catch (_: IOException) {
            } catch (_: IllegalArgumentException) { return null }
            if (attempt == 0) Thread.sleep(150)
        }
        return null
    }

    fun close(text: String): ByteArray = try { encrypt(text) } catch (_: GeneralSecurityException) { store.deleteEntry(alias); encrypt(text) } catch (_: ProviderException) { store.deleteEntry(alias); encrypt(text) }

    private fun encrypt(text: String): ByteArray {
        val cipher = Cipher.getInstance(ALGORITHM)
        cipher.init(Cipher.ENCRYPT_MODE, store.getKey(alias, null) as? SecretKey ?: create())
        return cipher.iv + cipher.doFinal(text.toByteArray())
    }

    private fun create(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
        init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        generateKey()
    }

    private companion object {
        const val ALGORITHM = "AES/GCM/NoPadding"
        const val IV = 12
    }
}
