# Chat in iOS and Android apps: how the pieces fit

For whoever changes the SDKs. App developers read [docs/mobile-chat.md](../docs/mobile-chat.md).

One **engine** per platform holds everything that matters: the key, who the user is, the secret, the conversations, the
network. Two **looks** draw it, and neither knows a key, a secret, a user id or an address of ZipLogger:

- `native`: the platform's own controls (Android views; UIKit).
- `web`: the browser SDK's own panel (`sdk_browser/engage/chat.js`) in a web view, from one file inside the SDK
  (`sdk_mobile/webview/`). It has no network except pictures over https.

Which one is shown: the app's `look` = `auto` (default) | `native` | `web`. `auto` follows ZipLogger → Engage → Settings → Chat →
"In mobile apps" (`chat.appLook` = `native` | `web` in the bootstrap answer; missing or unknown = `native`). A change is used the
next time the chat opens. Where the web view cannot be made (Android without a WebView package), `native` is shown instead.
Both looks show the same conversations, and switching loses nothing, the unsent draft included.

## Public API (same names on both platforms, in each one's idiom)

`ZipLoggerChat` is a singleton. All calls are for the main thread and never throw into the app; callbacks come on the main thread.
From Java a null can come where Kotlin's type says there is none: it is logged and ignored.

| | |
|---|---|
| `start(context, apiKey, options)` | `options`: `endpoint` (default `https://app.ziplogger.ai`, https only, except http to `localhost`, `127.0.0.1`, `10.0.2.2`), `look`, `labels` (map that replaces texts), `appVersion` (default: the app's own). Calling it again with other values replaces the first |
| `identify(userId, userHash?, name?, email?, traits?)` | As the browser's. `userHash`: HMAC made by the customer's server |
| `logout()` | Nobody is signed in. Their conversations are not shown any more, and this device gets no notifications about them |
| `open(from, message?)` | Opens the chat; `message` is put in the box, not sent. Answers false, and shows nothing, when the chat is off or not started |
| `close()`, `isOpen` | |
| `unread` , `onUnreadChange(listener)` | Answers the user has not seen. For a badge on the app's own button |
| `isAvailable`, `onAvailableChange(listener)` | Whether the workspace has the chat switched on. An app hides its button when not |
| `setPushToken(token?)` | FCM token / APNs token. The SDK never asks for permission. null = stop |
| `handleNotification(payload, from)` | True when the notification is about the chat; opens that conversation. Android: in `onCreate` only when the saved state is null, because an activity that is made again gets the old intent |

No launcher button is drawn over the app; the app has its own.

## Identity and secrets

- `anonymousId`: random, made once, kept. `userId` etc. are kept too, so that an app start before `identify` is the same person.
- Tokens per user, exactly as `conversations.js` `secret()`: a map user key → token, `''` for nobody; signing in moves the token of
  `''` over when the user has none, else sends it once as `earlier`; at most 5 users. The key is a hash of the user id, not the id.
- Tokens: iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`), Android private storage encrypted with a key in
  AndroidKeyStore. When the key is lost (restored backup), start with a new token; never crash. Excluded from backups.
- Before the first unlock after a restart none of it can be read, which must not be taken for "nothing stored". There is no engine then:
  `identify`, `logout` and `setPushToken` wait (also over another `start`), `open` answers false, and nothing is written.
- Nothing of it, and no message text, is ever logged.

## The engine

The same behaviour as `sdk_browser/engage/conversations.js`; its tests in `sdk_browser/test/engage.test.mjs` are the reference and
each platform has them too. In short: messages go one after the other in order, with ids made once; retries after 2 s and 6 s for
0/5xx/short 429; 404 and 409 move the words into a new conversation once; failed ones wait for "Try again" and block those after
them; a change of user drops everything on its way (a generation number); the thread is read from the last point with nothing
missing (`read`), never from the last message; "arrived" is told once. Unsent messages and the draft survive the app being killed.

Looking for answers, only while the app is in the foreground: chat open 4 s (thread) / 10 s (list), closed 30 s within an hour of the last
message, 2 minutes within 14 days, otherwise not; after failures 5 s doubling up to 5 minutes; after a 4xx that is not 429, 15 minutes.
On coming to the foreground at once. Never in the background: that is what push is for. No request at all before somebody
wrote or is signed with a `userHash`, except the one `bootstrap`, and the one that registers the device when the app gives a push token
(also in the background, see Push).

`bootstrap` is asked at start, after a change of user, and when the app comes back and the last one is older than `ttlSeconds`. The last
good answer (theme, chat) is kept for offline starts. `enabled:false` or no `chat` = not available; an open chat closes.

HTTP: `POST {endpoint}/engage/v1/...`, headers `X-Api-Key`, `Content-Type: application/json`. Every body has `anonymousId`, `userId?`,
`userHash?`, `platform` (`ios` | `android`), `appVersion`. Timeout 20 s. No redirects are followed. Answers above 2 MB are refused. Contract:
ZipLogger's `docs/engage/API_REFERENCE.md`. `chat/conversations`, `chat/thread`, `chat/messages`, `bootstrap` as the browser uses them.

## Push

- `POST /push/subscriptions` with `{ endpoint: <device token>, chatToken?: <the secret>, language? }`; sent when a token is set, when
  the user changes and when the secret is made or changes. `chatToken` is what ties the device to conversations: **a user id alone
  never makes a device get anybody's answers.** Retried like other calls; a 403 (`module_disabled`: no push in this workspace) is not an
  error for the app and is not asked again before the next start.
- `logout()` and `setPushToken(null)`: `POST /push/unsubscribe { endpoint }`, after `logout` registered again for nobody.
- What arrives about an answer: Android `data.zl_chat` = conversation id (and `notification.title/body`); iOS `ziplogger.chat`.
  Campaign notifications have `zl_id`/`zl_track` and no `zl_chat`: `handleNotification` answers false for them.
- While the chat is open on that conversation nothing needs to be shown; the server waits a few seconds and does not send when the answer was read.

## The look

Both looks draw the same things as `chat.js`: header (picture or first letter, title, reply time, back, close), greeting, day lines, "name · time",
bubbles, waiting and failed messages with "Try again", older messages, list of conversations with an unread mark, new conversation, email field
for people who are not signed in (`askEmail`, nobody signed in, no message yet), text box up to 5,000 characters. Colours from `theme` with
the same defaults and rules as `look()` in `dom.js` (only #rrggbb; `light` | `dark` | `auto`). Labels: the keys and English defaults of
`engage.js`. Right-to-left follows the app's layout direction; each message by its own text. Text is text: no HTML, no Markdown; only http(s)
addresses become links and open outside the app. No "typing", no "online": nothing the team did not say.
Accessibility: TalkBack/VoiceOver labels on every control, a new answer is announced (several at once in one text, "name: words" each), font
scaling, 44pt/48dp targets, keyboard never covers the box. Where there is little room above it (a phone lying down), the box keeps at least one
line, the email field scrolls, and the header goes away where it does not fit. An email that is none is said to be wrong, never left out silently.
What is opened from outside (`open`, a notification) while the list is on the screen leaves the list.
Pictures: https only, no cookies, failing = the letter.

## The web look's bridge

`chat.html` (built by `node sdk_mobile/webview/build.mjs`, copied into both SDKs; `--check` fails when a copy is old) has everything inline and
the policy `default-src 'none'; img-src https:; style-src 'unsafe-inline'; script-src 'sha256-…'` (or a nonce-free equivalent). No storage, no cookies.

App → page: `ZipLoggerChatView.state(<json>)`, all of it each time, only when it changed:
`{ theme, chat, labels, dir, language, current, list, messages, more, wantsEmail, draft, draftVersion, openVersion?, listing? }` (`list`, `messages` as `Conversations.list()/messages()`;
`draft` is read on the first one and whenever `draftVersion` changed). `openVersion` goes up each time something is opened from outside: the page leaves the list then. An app that
sends none loads the page again instead (iOS). `listing` is read on the first one only, by an app whose screen was made again: true begins with the list,
false with the thread, also when no conversation has begun. Without it the page begins with the list when there is one and `current` is null. The JSON is passed as data (a properly escaped literal: also `<`, U+2028, U+2029), never pasted together from text.

Page → app, one JSON string each (`ZipLoggerNative.post(json)` on Android through `addJavascriptInterface`/WebMessage; `webkit.messageHandlers.ziplogger` on iOS):
`{type:'ready'}`, `{type:'open',id}`, `{type:'begin'}`, `{type:'send',text,email?}`, `{type:'again',id}`, `{type:'older'}`, `{type:'draft',text}`,
`{type:'seeing',id|null|false}`, `{type:'link',url}`, `{type:'close'}`. The app treats them as untrusted: known types only, lengths checked, `link` only http(s), and
opens it outside. The web view allows no navigation at all, no new windows, no file access, no third-party content, no debugging in release builds.

## Not in this version

Files, a launcher button, other Engage modules (messages, tours, surveys) in apps, languages other than what `labels` gives.
