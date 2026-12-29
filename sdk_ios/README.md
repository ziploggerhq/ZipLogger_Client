# Vanraso chat for iOS

The two-way chat of [Vanraso](https://vanraso.com) inside an iPhone or iPad app: people write to you, your team answers in
Vanraso, and the answer arrives in the app. iOS 15 and later. No other packages.

> Vanraso was called ZipLogger until December 2026. Package names, class names, settings and your existing code stay the same.

It comes in two looks, and you choose:

- **native**: UIKit. Follows the system's text size, VoiceOver and right-to-left.
- **web**: the same panel as on your website, in a web view. The page is part of the package; nothing is loaded from a server.

Both use the same conversations, so changing the look loses nothing. Light or dark is the workspace's choice; both follow the
system's dark mode when its theme there is "auto".

## Install

In Xcode: File → Add Package Dependencies, and this address:

```
https://github.com/ziploggerhq/ZipLogger_Client
```

Choose "Up to Next Major Version" from `0.8.0`, and add the library `ZipLoggerChat` to your app. Earlier versions of the repository do
not have it. In a `Package.swift`:

```swift
.package(url: "https://github.com/ziploggerhq/ZipLogger_Client", from: "0.8.0")
// and in the target:
.product(name: "ZipLoggerChat", package: "ZipLogger_Client")
```

## Start

```swift
import ZipLoggerChat

// In application(_:didFinishLaunchingWithOptions:)
ZipLoggerChat.shared.start(apiKey: "zk_...")
```

Use a key made only for this app. Whoever has the app can read it.

Call everything on the main thread.

```swift
ZipLoggerChat.shared.open(from: self)                         // true when it opened
ZipLoggerChat.shared.open(from: self, message: "Order 1042: ") // with something already written, not sent
ZipLoggerChat.shared.close()
```

Your own button, with the number of unread answers. `isAvailable` is false while the chat is turned off in the workspace:

```swift
ZipLoggerChat.shared.onUnreadChange { unread in badge.text = unread > 0 ? "\(unread)" : nil }
ZipLoggerChat.shared.onAvailableChange { available in button.isHidden = !available }
```

Both tell about changes. Read `unread` and `isAvailable` for how it is now.

## Who is writing

```swift
ZipLoggerChat.shared.identify("user_1", userHash: hashFromYourServer, name: "Dana", email: "dana@example.com")
ZipLoggerChat.shared.logout()
```

With `userHash` people find their conversations again on another device. It is an HMAC that **your server** makes with the
identity secret of the workspace. Never put that secret in the app.

Call `logout()` when somebody signs out: their conversations are not shown any more, and this device gets no notifications about them.

## Options

```swift
let options = ZipLoggerChatOptions(look: .web, labels: ["writeMessage": "Ask us anything…"])
ZipLoggerChat.shared.start(apiKey: "zk_...", options: options)
```

| Option | |
|---|---|
| `look` | `.auto` (default): what the workspace chose; a change is used the next time the chat opens after the SDK heard of it, which can take some minutes. `.native` and `.web` decide it in the app |
| `labels` | Your words, for another language or another tone. Missing ones are in English |
| `endpoint` | Your own Vanraso. `https`, or `http` for localhost |
| `appVersion` | Default: the version of the app |

Labels: `close`, `send`, `back`, `invalid`, `retry`, `unread`, `chat`, `conversation`, `conversations`, `newConversation`,
`writeMessage`, `you`, `team`, `older`, `notSent`, `chatEmail`. The title, greeting, colors and team name come from the workspace.

If the web view cannot start, the native look is shown instead.

## Notifications

The app needs the Push Notifications capability, and asks for permission itself; the SDK never does.

```swift
func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
    ZipLoggerChat.shared.setPushToken(token)      // nil stops them
}

func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    if !ZipLoggerChat.shared.handleNotification(response.notification.request.content.userInfo) {
        // One of your own.
    }
    done()
}

func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    // Nothing over the conversation that is being read.
    done(ZipLoggerChat.shared.isShowing(notification.request.content.userInfo) ? [] : [.banner, .sound])
}
```

`handleNotification` opens the conversation and answers true when the notification is about the chat. The workspace needs push turned on.

## What is kept on the device

- What opens the conversations, and `userHash`: in the Keychain, on this device only.
- Messages not sent yet, the draft and the id of this installation: a file that is not in backups.

A message that could not be sent stays, also when the app is closed, and is sent at the next start. Deleting the app deletes
the file. iOS keeps the Keychain entry until the app is installed again; at its first start then, the SDK erases it.

The package has a privacy manifest: name, email, user id, device id and support messages, linked to the person, for the app to
work, not for tracking. Check that it matches what you pass to `identify`.

Before somebody writes or is signed in with a `userHash` there is one request, which asks how the chat is set up, and one more that
registers the device when the app gives a push token. The SDK looks for answers only while the app is in front. When iOS starts the
app in the background, it can still register the push token and send messages that are waiting.

## Objective-C

`ZLChat`, `ZLChatOptions` and `ZLChatLook`:

```objc
[ZLChat.shared startWithApiKey:@"zk_..." options:nil];
[ZLChat.shared openFrom:self message:nil];
```

## Working on it

| | |
|---|---|
| `Sources/ZipLoggerChatCore` | Everything but the screen. Foundation only, also builds on Linux |
| `Sources/ZipLoggerChat` | UIKit, WebKit, Keychain. `Resources/chat.html` is made by `sdk_mobile/webview/build.mjs`: do not edit it here |
| `Example` | The sample app and its UI tests |
| `e2e` | The stand-in server, and the script for the UI tests |

`Package.swift` is in the root of the repository, because Swift Package Manager looks only there. From the root:

```bash
swift test --scratch-path /tmp/zl-ios                    # the core; macOS or Linux

node sdk_ios/e2e/server.mjs                              # and, in another terminal, with real requests:
ZL_LIVE=1 swift test --scratch-path /tmp/zl-ios

bash sdk_ios/e2e/run.sh                                  # the UI tests in a simulator; macOS, Xcode 16, Node, XcodeGen
```

To try the sample app: `node sdk_ios/e2e/server.mjs`, `cd sdk_ios/Example && xcodegen`, open the project, and set in the scheme
`ZL_KEY=zk_sample`, `ZL_ENDPOINT=http://localhost:15960` and, if you like, `ZL_LOOK=native` or `web`.
