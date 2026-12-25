# Click heatmaps

Where people click on each page, from `@ziplogger/browser` 0.13.0. A separate entry with no dependencies: an app that does
not import it does not carry it.

```js
import { attachHeatmap } from '@ziplogger/browser/heatmap'

const heatmap = attachHeatmap(ziplogger, {
  enabled: true,
  hasConsent: false,        // nothing is listened to until this is true
  sampleRate: 0.25,         // a quarter of the sessions
})
heatmap.setConsent(true)    // connect this to your consent banner
heatmap.setConsent(false)   // stops, and drops clicks not sent yet
```

See them in ZipLogger under **Events → Heatmaps**. When you also use [session replay](session-replay.md), the clicks are
drawn over the page as a replay recorded it; without it, over an outline of the clicked elements.

| Option | Default | |
|---|---|---|
| `enabled` | `false` | |
| `hasConsent` | `false` | Separate from the consent of replay and RUM |
| `sampleRate` | `0.25` | Share of sessions, 0 to 1. The whole session is in or out. An invalid value records nothing |
| `maxClicksPerPage` | `30` | Per page of a visit; at most 200 |
| `getRoute` | the path | The page's name. By default the path with numbers, UUIDs and long ids replaced by `:id`; at most 200 characters |
| `ignoreSelector` | | Clicks inside matching elements are never recorded |
| `deadClicks` | `false` | Mark clicks on a button or link after which nothing happened for a second |

## What is sent

One `heatmap_click` product event per click, in the same batches as your other events:

| Property | |
|---|---|
| `hm_route`, `hm_el`, `hm_tag` | The page, the element and its tag |
| `hm_x`, `hm_y` | Where on the page, in thousandths of its width and height |
| `hm_ex`, `hm_ey`, `hm_ew`, `hm_eh` | Where on the element, in thousandths of it; and its size, in thousandths of the page |
| `hm_pw`, `hm_ph`, `hm_vw`, `hm_vh` | Page and window size in CSS pixels |
| `hm_rage` | `1` on the third click within a second and 40 pixels on one element |
| `hm_dead` | `1` with `deadClicks`, on a click that changed nothing |
| `hm_sampled` | The sample rate, in thousandths |

A click on something inside a link, button or other control counts for the control. The element is named by its `id` or
`data-testid` when that looks like a name somebody wrote, and otherwise by its place: `#menu>li:nth-of-type(2)>a`. Give the
elements you care about an `id` or a `data-testid`, and they keep their history when the page around them changes.

## What is never sent

- Text, values, labels, links, classes or any other attribute of an element, and nothing that is typed.
- The page's address: only its templated path (or what `getRoute` returns). No query string, no title.
- Clicks inside anything session replay masks or leaves out: `data-ziplogger-mask`, `data-ziplogger-ignore`, password, card
  and one-time-code fields, your `sessionReplay.maskSelector` and `blockSelector`; and inside `data-zl-no-track`. The place
  of a click alone gives away what was typed on an on-screen keypad. If one of your selectors is not valid, nothing is recorded.
- Clicks made by scripts, and key presses on a focused button.

If a path of yours holds something personal that is not a number or a long id (`/people/jane-doe`), give a `getRoute`.
An `id` or `data-testid` is sent as it is written, unless it looks generated: put `data-ziplogger-ignore` on elements whose id
names a person.

## Volume

Every recorded click is one product event of about 600 bytes and counts like any other. Clicks per month is roughly
`sessions x sampleRate x clicks per session`: 100,000 sessions with 12 clicks each at the default 0.25 are 300,000 events.
A few thousand clicks per page are plenty for a heatmap, so a busy site can sample far lower.

## Dead clicks

A click on a link or button is held back for a second. Any change to the page, scrolling, a focus move, a form submit, a
navigation or a request seen by `instrumentFetch` makes it an ordinary click. Links that open a new tab or a download, form
fields and disabled controls are never counted. It is a heuristic: copying to the clipboard, a sound or a drawing on a canvas
looks like nothing happened.
