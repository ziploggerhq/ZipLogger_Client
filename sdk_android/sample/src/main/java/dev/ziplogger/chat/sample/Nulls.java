package dev.ziplogger.chat.sample;

import android.content.Context;
import android.content.Intent;
import dev.ziplogger.chat.ZipLoggerChat;
import dev.ziplogger.chat.ZipLoggerChatOptions;
import java.io.IOException;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/** A null for everything Kotlin calls never null, while the chat is there. In Java, because Kotlin would not compile it. For e2e/run.mjs. */
final class Nulls {
    private Nulls() {}

    static void give(Context context) throws IOException {
        ZipLoggerChat.start(null, null);
        ZipLoggerChat.start(context, null, null);
        ZipLoggerChatOptions options = new ZipLoggerChatOptions();
        options.setLabels(null);
        options.setEndpoint(null);
        options.setLook(null);
        ZipLoggerChat.identify(null);
        ZipLoggerChat.identify(null, null, null, null, null);
        ZipLoggerChat.open(null);
        ZipLoggerChat.open(null, null);
        ZipLoggerChat.onUnreadChange(null).close();
        ZipLoggerChat.onAvailableChange(null).close();
        ZipLoggerChat.isShowing(null);
        ZipLoggerChat.isShowing(Collections.singletonMap("zl_chat", null));
        ZipLoggerChat.handleNotification((Intent) null, null);
        ZipLoggerChat.handleNotification((Map<String, String>) null, null);
        ZipLoggerChat.handleNotification(Collections.singletonMap("zl_chat", "a-1"), null);
        Map<String, Object> traits = new HashMap<>();
        traits.put(null, "nobody");
        traits.put("plan", null);
        ZipLoggerChat.identify("java", null, null, null, traits);
        ZipLoggerChat.identify("java", null, null, null, null);
        ZipLoggerChat.setPushToken(null);
    }
}
