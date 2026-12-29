# Vanraso chat for Android

The two-way chat of [Vanraso](https://vanraso.com) inside an Android app: people write to you, your team answers in Vanraso,
and the answer arrives in the app. Android 7.0 (API 24) and later. No dependencies except Kotlin's standard library.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

It comes in two looks, and you choose:

- **native**: Android's own controls. Follows the system's text size, dark mode, TalkBack and right-to-left.
- **web**: the same panel as on your website, in a web view. The page is part of the package; nothing is loaded from a server.

Both use the same conversations, so changing the look loses nothing, not even a message that is half written.

## Install

From Maven Central:

```kotlin
dependencies { implementation("dev.ziplogger:ziplogger-chat-android:0.2.0") }
```

Your app has to compile against API 34 or later (`compileSdk`), and with Kotlin 2.0 or later if it is written in Kotlin. The package brings its own rules for R8 and needs only the
`INTERNET` permission, which it declares itself.

## Start

```kotlin
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        ZipLoggerChat.start(this, "zk_...")
    }
}
```

Use a key made only for this app. Whoever has the app can read it.

Call everything on the main thread. Nothing throws into your app, also not for a `null` from Java; what goes wrong is in logcat under
`ZipLoggerChat`.

```kotlin
ZipLoggerChat.open(this)                       // true when it opened
ZipLoggerChat.open(this, "Order 1042: ")       // with something already written, not sent
ZipLoggerChat.close()
```

The SDK draws no button over your app. Your own button, with the number of unread answers (`isAvailable` is false while the chat is
turned off in the workspace, and `open` answers false then):

```kotlin
val unread = ZipLoggerChat.onUnreadChange { n -> badge.text = if (n > 0) "$n" else "" }
val available = ZipLoggerChat.onAvailableChange { on -> button.isVisible = on }
// In onDestroy: unread.close(); available.close()
```

Both tell about changes. Read `unread` and `isAvailable` for how it is now.

## Who is writing

```kotlin
ZipLoggerChat.identify("user_1", hashFromYourServer, name = "Dana", email = "dana@example.com")
ZipLoggerChat.logout()
```

The second one is the lower-case hex HMAC-SHA256 of the user id, which **your server** makes with the identity secret of the workspace.
Never put that secret in the app. With it people find their conversations again on another device; without it a conversation stays on
the device it began on.

Call `logout()` when somebody signs out: their conversations are not shown any more, and this device gets no notifications about them.
What they had written and not sent is deleted from the device.

## Options

```kotlin
ZipLoggerChat.start(this, "zk_...", ZipLoggerChatOptions().apply {
    look = ZipLoggerChatLook.WEB
    labels = mapOf("writeMessage" to "Ask us anything…")
})
```

| Option | |
|---|---|
| `look` | `AUTO` (default): what the workspace chose under Engage → Settings → Chat; a change is used the next time the chat opens after the SDK heard of it, which can take some minutes. `NATIVE` and `WEB` decide it in the app |
| `labels` | Your words, for another language or another tone. Missing ones are in English |
| `endpoint` | Your own Vanraso. `https`, or `http` for `localhost`, `127.0.0.1` and `10.0.2.2` |
| `appVersion` | Default: the version name of the app |

Labels: `close`, `send`, `invalid`, `retry`, `unread`, `chat`, `conversation`, `conversations`, `newConversation`, `writeMessage`, `you`,
`team`, `older`, `notSent`, `chatEmail`. The title, greeting, colours and team name come from the workspace.

Dark or light, and right-to-left, follow the phone and the language of the app. The workspace can fix the colours to light or dark.

The native look is shown instead of the web one where there is no web view, where it is older than Chromium 90, or when it stops.

## Notifications

With Firebase Cloud Messaging. The SDK has no part of Firebase in it, and never asks for the permission: your app does both.

```kotlin
class Messages : FirebaseMessagingService() {
    override fun onNewToken(token: String) { Handler(Looper.getMainLooper()).post { ZipLoggerChat.setPushToken(token) } }

    // Only called while the app is in front. Otherwise Android shows the notification itself.
    override fun onMessageReceived(message: RemoteMessage) {
        if (ZipLoggerChat.isShowing(message.data)) return      // it is being read
        // Show your notification, with message.data as extras of the intent.
    }
}

class MainActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        FirebaseMessaging.getInstance().token.addOnSuccessListener { ZipLoggerChat.setPushToken(it) }
        // Not when Android makes the activity again: it gets the old intent then, and the chat would open once more.
        if (state == null) ZipLoggerChat.handleNotification(intent, this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        ZipLoggerChat.handleNotification(intent, this)
    }
}
```

`handleNotification` opens the conversation and answers true when the notification is about the chat, and false for every other one.
`setPushToken(null)` stops them. The workspace needs push turned on.

## What is kept on the device

- What opens the conversations, and the hash: encrypted with a key of the Android Keystore.
- Messages not sent yet, the draft, the id of this installation and who is signed in: a file only this app can read.

None of it is in backups. A message that could not be sent stays, also when the app is closed, and is sent at the next start.

Before somebody writes or is signed in with a hash there is one request, which asks how the chat is set up, and one more that
registers the device when the app gives a push token. The SDK looks for answers only while the app is in front. When Android starts the
app in the background, it can still register the push token and send messages that are waiting. Nothing people write goes to the log.

An app that Android starts before the phone is unlocked for the first time after a restart can call `start` as always. The files cannot be
read before that: `identify`, `logout` and `setPushToken` are done after the unlocking, and `open` answers false until then.

## Java

```java
ZipLoggerChat.start(this, "zk_...");
ZipLoggerChat.open(this);
ZipLoggerChat.onUnreadChange(n -> badge.setText(n > 0 ? String.valueOf(n) : ""));
```

## Working on it

| | |
|---|---|
| `chat/…/engine` | Everything but Android. Tested on the JVM |
| `chat/…/platform`, `chat/…/ui` | Network, Keystore, the activity and the two looks |
| `chat/src/main/assets/ziplogger/chat.html` | Made by `sdk_mobile/webview/build.mjs`: do not edit it here |
| `sample` | An app that uses it |
| `e2e` | The stand-in server, the tests on an emulator, and `reader`, the small app that tells them what is on the screen |

Needs JDK 17 or later and the Android SDK (`ANDROID_HOME`).

```bash
./gradlew :chat:testDebugUnitTest :chat:lintRelease

# On a running emulator with API 33 or later that lets the shell be root (an image without Google Play); Node 22 or later
./gradlew :sample:assembleDebug :reader:assembleDebug
node e2e/run.mjs                      # all of it, or: node e2e/run.mjs "native:" "a link"
./gradlew :sample:assembleMinified    # the same after R8
node e2e/run.mjs --apk sample/build/outputs/apk/minified/sample-minified.apk

./gradlew :chat:centralBundle         # what a release sends to Maven Central, unsigned: chat/build/repository, and packed in chat/build/central
```

`run.mjs` erases the data of the sample app and changes settings of the emulator (animations, text and display size, language, accessibility service).
A release is a tag: [PUBLISHING.md](../PUBLISHING.md). To try the sample by hand: `node e2e/server.mjs`, then start the app.
