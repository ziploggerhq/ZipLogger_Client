# Chat in iOS and Android apps

People write to you from inside your app, your team answers in ZipLogger under **Engage → Chat**, and the answer arrives in the
app. The same conversations and the same inbox as the [chat on your website](../sdk_browser/README.md).

| | iOS | Android |
|---|---|---|
| Needs | iOS 15 | Android 7.0 (API 24); the app compiles against API 34 or later, and with Kotlin 2.0 or later if it is written in Kotlin |
| Install | Swift package `https://github.com/ziploggerhq/ZipLogger_Client`, from `0.7.0` | `dev.ziplogger:ziplogger-chat-android:0.1.0` from Maven Central |
| Code | [`sdk_ios`](../sdk_ios/README.md) | [`sdk_android`](../sdk_android/README.md) |

> **First versions.** They were tested in the iOS simulator and an Android emulator, not yet on real phones. Notifications were tested
> against stand-ins for Apple's and Google's servers, not against the real ones.

## Switch it on

In ZipLogger, **Engage → Settings → Chat**. Until the chat is on there, `isAvailable` is false and `open` shows nothing.

## Two looks, and you choose

| | |
|---|---|
| **Native** | The phone's own controls. Follows the system's text size, screen reader and right-to-left |
| **Web** | The panel visitors see on your website, in a web view. The page is inside the SDK: nothing is loaded from a server |

Choose in one of two places:

- **In ZipLogger**: Engage → Settings → Chat → **In mobile apps**. It works without a new version of your app, and shows the next time
  the chat opens after the app heard of it.
- **In the code**: `look` = native or web. The code wins. The default, auto, follows ZipLogger.

Both looks show the same conversations. Changing the look loses nothing, not even a message that is half written. Both follow the
system's dark mode when the workspace's theme is "auto"; otherwise they are light or dark as the workspace chose.

## Start

Use a key made only for this app: whoever has the app can read it. Call everything on the main thread.

```swift
// iOS, in application(_:didFinishLaunchingWithOptions:)
ZipLoggerChat.shared.start(apiKey: "zk_...")
// or, with the look fixed here:
ZipLoggerChat.shared.start(apiKey: "zk_...", options: ZipLoggerChatOptions(look: .web))
```

```kotlin
// Android, in Application.onCreate
ZipLoggerChat.start(this, "zk_...")
// or, with the look fixed here:
ZipLoggerChat.start(this, "zk_...", ZipLoggerChatOptions().apply { look = ZipLoggerChatLook.WEB })
```

The SDK draws no button over your app. Open the chat from a button of your own, with the number of unread answers on it:

```swift
ZipLoggerChat.shared.open(from: self)
ZipLoggerChat.shared.onUnreadChange { unread in badge.text = unread > 0 ? "\(unread)" : nil }
ZipLoggerChat.shared.onAvailableChange { available in button.isHidden = !available }
```

```kotlin
ZipLoggerChat.open(this)
ZipLoggerChat.onUnreadChange { unread -> badge.text = if (unread > 0) "$unread" else "" }
ZipLoggerChat.onAvailableChange { available -> button.isVisible = available }
```

The listeners tell about changes. Read `unread` and `isAvailable` for how it is now.

## Who is writing

```swift
ZipLoggerChat.shared.identify("user_1", userHash: hashFromYourServer, name: "Dana", email: "dana@example.com")
ZipLoggerChat.shared.logout()
```

```kotlin
ZipLoggerChat.identify("user_1", hashFromYourServer, name = "Dana", email = "dana@example.com")
ZipLoggerChat.logout()
```

`userHash` proves that the user id is true: the lower-case hex HMAC-SHA256 of the user id, made by **your server** with the identity
secret of the workspace. Never put that secret in the app. With the hash people find their conversations on every device; without
it, a conversation stays on the device it began on.

Call `logout()` when somebody signs out: their conversations are not shown any more, and this device gets no notifications about them.

## Notifications about answers

1. Set up APNs and FCM in ZipLogger, under Engage → Settings → Push channels.
2. Your app asks for the permission. The SDK never does.
3. Hand the device's token to the SDK each time there is one: `setPushToken(token)`. `nil` or `null` stops them.
4. When a notification is opened, ask the SDK first: `handleNotification(...)` opens the conversation and answers true when it is
   about the chat, and false for every other notification. On Android, ask in `onNewIntent`, and in `onCreate` only when the saved
   state is null: an activity that Android makes again gets the old intent, and the chat would open once more.

   ```kotlin
   override fun onCreate(state: Bundle?) {
       super.onCreate(state)
       if (state == null) ZipLoggerChat.handleNotification(intent, this)
   }

   override fun onNewIntent(intent: Intent) {
       super.onNewIntent(intent)
       ZipLoggerChat.handleNotification(intent, this)
   }
   ```

The phone is told about 8 to 10 seconds after your team answers, and not at all when the answer was read by then. Only phones that
hold the secret of the conversation, or whose user was signed with a `userHash`, are told. A user id alone is not enough.

## What the SDK keeps and sends

- What opens the conversations is in the Keychain on iOS, and encrypted with a key of the Android Keystore on Android. It is not in backups.
- A message that could not be sent stays, also when the app is closed, and is sent at the next start.
- Before somebody writes or is signed in with a `userHash` there is one request, which asks how the chat is set up, and one more that
  registers the device when the app gives a push token. The SDK looks for answers only while the app is in front.
  When the phone starts the app in the background, it can still register the push token and send messages that are waiting.
- On iOS the Keychain entry stays when the app is deleted, until the app is installed and started again.
- Nothing people write goes to the log.

## Not in it

Files and pictures in messages, a floating button, and the other parts of Engage (messages, tours, surveys). Texts are in English
unless you give your own in `labels`.
