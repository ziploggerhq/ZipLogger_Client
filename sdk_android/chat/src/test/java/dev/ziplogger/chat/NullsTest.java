package dev.ziplogger.chat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import java.util.Collections;
import java.util.Map;
import org.junit.Test;

/** In Java, because Kotlin would not compile it: a null where there should be something is ignored, and never thrown back at the app. */
public class NullsTest {
    private static final Map<String, String> ABOUT_THE_CHAT = Collections.singletonMap("zl_chat", "a-1");

    @Test
    public void nothingThrows() throws Exception {
        Context context = new ContextWrapper(null);
        ZipLoggerChat.start(null, null);
        ZipLoggerChat.start(context, null);
        ZipLoggerChat.start(context, null, null);
        ZipLoggerChat.identify(null);
        ZipLoggerChat.identify(null, null, null, null, null);
        ZipLoggerChat.setPushToken(null);
        ZipLoggerChat.logout();
        ZipLoggerChat.close();
        assertFalse(ZipLoggerChat.open(null));
        assertFalse(ZipLoggerChat.open(null, null));
        ZipLoggerChat.onUnreadChange(null).close();
        ZipLoggerChat.onAvailableChange(null).close();
        assertFalse(ZipLoggerChat.isShowing(null));
        assertFalse(ZipLoggerChat.handleNotification((Intent) null, null));
        assertFalse(ZipLoggerChat.handleNotification((Map<String, String>) null, null));
        assertTrue(ZipLoggerChat.handleNotification(ABOUT_THE_CHAT, null));
    }

    @Test
    public void optionsKeepWhatTheyHad() {
        ZipLoggerChatOptions options = new ZipLoggerChatOptions();
        options.setLabels(Collections.singletonMap("send", "Go"));
        options.setLabels(null);
        options.setEndpoint(null);
        options.setLook(null);
        options.setAppVersion(null);
        assertEquals("Go", options.getLabels().get("send"));
        assertEquals("https://app.ziplogger.ai", options.getEndpoint());
        assertEquals(ZipLoggerChatLook.AUTO, options.getLook());
    }
}
