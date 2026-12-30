# Browser input

What a channel is and how one is chosen: [channels.md](channels.md). This page is about the input of the browser channel.

Planners in `src/capabilities/providers` take values and a random source.
They return timed points or typing steps without reading a page. The actor
owns the cursor position and cancellation signal. A plugin can supply points
instead; it does not get a page. Each point's dt is the delay **after** sending
it, not an absolute timestamp.

Three executors deliver plans (`src/core/inputPlan.ts`) and commands, and
change nothing about them:

| Executor | For |
|---|---|
| `src/capabilities/execution/CdpExecutor.ts` | Mouse and keys. It is below the browser runtime, so that capability adapters do not import the runtime. Unheld moves retain their bounded acknowledgement wait. Drags wait for each answer |
| `src/browser/input/TouchExecutor.ts` | One finger: tap, hold, drag, swipe, planned in `src/capabilities/providers/touchPlan.ts` |
| `src/browser/input/ReplayExecutor.ts` | What a person does in the live view. It plans nothing |

A page takes what the device of its profile has. The mouse on a phone and the
finger on a computer are refused with `UNSUPPORTED` before anything is sent,
whoever asks. So the local attempts at sliders and ordered clicks, which need
a mouse, are not made on a phone; the challenge goes on to the agent.
Playwright's own `locator.click()` always is a mouse: `clickControl` takes its
place.

`npm run lint:arch` finds input that goes around the executors: `page.mouse`,
`page.keyboard`, `page.touchscreen`, `Input.*` sent through DevTools, and
clicks and keys on locators. Tests: `tests/input_port.test.ts`,
`tests/input_executors.test.ts`.

## Live view

In the desktop window, input goes directly to the local browser. In the
mirror, a primary contact starts on press. While dragging, the mirror
requests a fresh frame every 50 ms, with only one capture in flight.
The tab input lane stays reserved for this contact. Down goes out as
soon as the lane and session are ready. Moves and up use the original
sample times plus one 80 ms buffer relative to down. A late packet or a
busy computer moves the rest of the drag back as a whole, by at most
650 ms, and the pauses stay as they were. The buffer extends the
first interval, not each chunk. Browser scheduling and event coalescing
can still affect delivery.

Stream packets are `{kind:"human.stream",id,chunk,count,samples}`. The
packet index and the sample sequence count independently from zero.
Empty packets keep a stationary hold alive every 180 ms. An interrupted
stream loses the hold after 650 ms (checked every 50 ms). Leaving the
mirror, cancelling the pointer, changing target, missing a sample or
exhausting the buffer stops playback and releases the original target.
Some input may already have taken effect. Inspect the picture before
retrying. Reproduce with `node --import tsx tests/live_slider_e2e.ts`.

Complete key groups, hover and legacy gestures still use
`{kind:"human.raw",count,samples}`. Samples have a
zero-based seq and monotonic t (ms); pointer coordinates are relative to
the frame. Only a single primary contact is supported. Use Send for pasted
or composed text; no phonetic keys are inferred. The server rejects gaps,
unclosed contacts, groups longer than 15 s or over 4096 samples. If delivery
fails, inspect the frame before repeating. Input is never automatically retried.
The human.raw ledger entry contains counts, not samples or key values.

A key arrives as the key it was: `code` and `keyCode` come from the person's
own browser, so the right Shift, the number pad and the layout of another
country's keyboard stay what they are. A sender that leaves `keyCode` out gets
the place the letter has on an American keyboard. Two presses within 500 ms and
4 px are a double click.

## Time of a pointer move

A move gets its time from distance and target size (Fitts's law) and its
number of samples from that time, so a far small link takes longer than a
large button next to the pointer. The speed is the profile's own, between 3.7
and 4.9 bits a second: the lowest and highest mean of a mouse in the studies
listed by Soukoreff and MacKenzie (2004). The width is the smaller side of the
target (MacKenzie and Buxton, 1992).

Three numbers are engineering choices: `POINTER_PACE` (a move takes 13% of a
person's time, so that an ordinary one is not slower than before), 32 px for a
target of unknown size, and 3 to 60 samples. `browser.mouse.minSteps` and
`maxSteps` other than the shipped 8 and 20 are used as they are, whatever the
distance; `minDelayMs` and `maxDelayMs` are the time between samples.
Constants with their sources: `src/core/profileHabits.ts`.

Measure with a page of your own. Do not fit these numbers to a detector.

## Scrolling and text

Select the scroll provider via the existing plugins set_slot operation.
Module providers export manifest and planScroll; process plugins use
kind scroll and exchange JSON lines: {id,request} -> {id,steps}. The
request contains signed pixel deltas x and y, viewport (nullable), and
purpose (action, idle or restore). Each step is {x,y,dt}, with a trailing
delay in milliseconds. Preserve direction and totals. Invalid plans,
more than 64 steps or over 1500 ms of delays use the built-in plan before
delivery. An interrupted delivery never restarts from the beginning.
The built-in viewport chunk size and frame delay are engineering limits,
not measurements of human behavior.

Clearing a resolved empty editor skips deletion. Non-ASCII typing steps
use Chromium IME composition and commit, without guessing phonetic keys.

A field is filled by its kind, however the call names it: by `ref`, by a
selector, by role and name, by the focus, in `batch` or in a saved script
(`src/browser/actions/fillField.ts`; the kinds: `src/browser/perception/fieldKind.ts`).

| Kind | What `fill` does |
|---|---|
| Text | A click or a tap, then keys |
| `date`, `time`, `datetime-local`, `month`, `week`, `color`, `range` | The value is set as a whole, and the page gets `input` and `change` once each. Chrome takes the keys of a date part by part, in the order of the language |
| Box, radio button, switch | A click when its state is another one |
| `select`, combobox without a text of its own | The option is chosen |

`type` differs in two things: it adds to the text that is there, and it types
into a combobox of the page's own make. A label stands for its field, also where
the page shows nothing else of it. Before a value is set, the mouse goes to the
field. A finger taps a date or a time, which gives it the focus; it leaves colours
and sliders alone, because a tap opens the browser's own window for a colour and
moves the thumb of a slider. A picker that a page opens on the tap is closed with
Escape: left open, it takes the keys meant for the page. A value the field does not
take (`31.12.2026`, 150 on a slider up to 100) is refused with the form it takes,
before anything is sent.

A text that a page takes in several fields, such as a code in six boxes, is
typed in one call (`src/browser/actions/enterText.ts`). When a field is full and
the page answers the key by moving the focus to the empty field after it, of the
same kind and in the same form or group, typing goes on there, by keys and by
touch. Any other move of the focus is taken back: a search box, another form, a
click of a person. If the page does not lead on within 400 ms, the rest is typed
into the field it was meant for, and the outcome says what the field kept. A
pasted code goes into the first box and is the page's own matter. Which fields
belong together is read from their limits, size and place, never from words
(`src/browser/perception/splitFields.ts`). What such boxes hold is a secret: a
snapshot shows `filled (value hidden)`, and results give only the length.

## What a page can go wrong by

`tests/input_events.test.ts` writes down every input event a page gets, for an
agent's actions and for a person's in the live view, on this computer, on a
profile that shows a Mac and on a phone. `tests/helpers/inputFaults.ts` names
what is malformed: a key without `code` or `keyCode`, a key or a button that is
never let go, a click without its press, a point beside the control, a mouse on
a phone, a shortcut of another system. Only faults that make a page do the
wrong thing are looked for. Whether input looks like a person has no standard
and is not checked.

- **Text that no key wrote** (Chinese, everything on a phone, text entered at
  once) comes with the key event of an input method: `keydown` and `keyup` with
  `keyCode` 229. Many pages do their work on `keyup`: suggestions, counters, a
  button that wakes up. They had the text and did not know.
- **Shortcuts** that Waymark presses itself, and `ControlOrMeta+…` of an agent,
  use Command where the page sees a Mac (`navigator.platform`) and Control
  elsewhere. Where that is not this computer's own, the event also carries the
  command for the browser, so that select all works in a plain field as in an
  editor with keys of its own.
- **Clearing on a phone** presses Backspace on the selection, as anywhere. It
  used to change the page past the editor, and an editor that keeps its own
  text wrote the new one behind the old. One that cannot be cleared this way is
  reported and gets no text.

## Links that need an app

`intent:`, `tel:`, `mailto:` and every other scheme that is not the web's
belong to a program of the computer. There is no page behind them. The reply to
an act, or to the next `snapshot`, `read` or `navigate` when the page goes there
by itself, has `appLink` with the `scheme`, the `url` and a `note`. The act's
`outcome` is `observed`. An address that turns out to lead to an app fails with
`NAVIGATION_FAILED` and the same `appLink`.

An agent starts no program this way, also when the computer has one for the
scheme. In a tab of the desktop window a link starts one only within five
seconds of a person's own press. Chrome and Edge ask over the tab whether to
start it, and until that is answered no click arrives in the tab, a reload
does not end it, and nobody may be at the screen. So while an agent's press
counts, Waymark keeps the document from going to such an address
(`src/browser/session/appLinks.ts`). A person's press in the same tab ends
that, and the browser does what it always does.

Behind a redirect and in a frame Chrome and Edge cannot be kept from asking.
The `note` says so then; opening another site in the tab ends the question. A
page that only shows "open in the app" and has not tried to is an ordinary page
to Waymark.

## Phone profiles

In Accounts, choose **New account > Device > Phone**, then a model. This
creates a separate anonymous profile that is that phone; a computer is the
default, and an existing or signed-in account is never converted. By settings:

```json
{"profiles":{"anon-phone":{"cookies":{"anonymous":true},"device":{"form":"phone","model":"Pixel 7","orientation":"portrait"}}}}
```

The phones are rows of one table (`src/core/phoneLayout.ts`): Pixel 7 and
Pixel 5. A list of models is drawn from by profile and seed; landscape swaps the
dimensions. Phones use touch; `input: mouse` is for comparisons. The browser
folder is separate by model, orientation and input. Do not use phones for
cookie import or schedules. Automatic rotation is rejected.

**What is the phone's.** The session that owns the tab sets it before the first
document, so a new tab, a popup and a frame of another site have it from their
first script, and it stays after a picture, a viewport change, a restart and a
crash of the browser:

- User-Agent, all client hints (`mobile`, `model`, `platform`, `platformVersion`,
  `formFactors`; architecture and bitness are empty, as Chrome for Android sends
  them) and the request headers, service worker registration included.
- `navigator.platform`, cores, memory, touch points, screen, DPR, orientation,
  viewport, and the `pointer` and `hover` media features.
- Interfaces only a computer's Chrome has (HID, eye dropper, local fonts, screen
  capture, document picture-in-picture, `new Notification()` and others) are
  switched off by start options, and `window.orientation` is on. The names are
  from the feature list of Chromium 159 (`PHONE_FEATURES`).
- `navigator.connection.type` is Wi-Fi, or none without a network. Speed and
  latency are this computer's own. Motion sensors read a phone that lies
  still.

Three values go by script. For two Chrome has no control: the platform a worker
names, and memory where this machine has another amount. The third is the kind of
connection: Chrome forgets what it was told whenever a DevTools session of the
page ends.

**What is not.** Nothing was recorded from a real phone, so the doctor never
calls a profile verified. `waymark doctor fingerprint --profile NAME` fails when
the surfaces disagree with the template, and lists what stays this computer's:
the graphics card in WebGL and WebGPU, fonts, codecs, storage, cameras, and
interfaces a phone has and a computer does not (contacts, NFC). Sensors never
move, and no keyboard is drawn. In a real window of a small phone, the
frame of another site reads the window's own `outerWidth`.

Use Chrome (the default) for phones. Edge gets the same values and was not
measured. In the desktop app's own tabs start options do not reach one profile,
so the computer's interfaces stay there. Firefox and Camoufox are refused. With
`persona: off` only the layout is a phone's.

**Tablets and iPhones are not offered.** Chrome 159 tells `Desktop` as the form
factor of an Android tablet and asks for desktop pages on large ones, so a
tablet's answers depend on a setting nobody recorded here; a row in the table
would be a guess. An iPhone runs WebKit, and Chromium cannot pass for it by any
setting.

**Input.** Click taps, scroll swipes and drag traces a contact. No hover or
modifier chords. In the live view a person's finger is a finger, and so is their
mouse at a computer: a press is a touch, the wheel is a swipe, and moving the
mouse touches nothing. In the browser's own window a mouse stays a mouse.
Right-click holds for 900 ms and cancels the contact to avoid accidental
activation. When Chromium supplies no native menu, Waymark dispatches a DOM
contextmenu event (untrusted); it cannot open a native Android menu. Idle input
allows only pauses and scrolling. Swipe distances are requests, not guaranteed
offsets; inspect the measured scroll result.

**The keyboard.** On a touch profile a text field that has the focus after a tap
takes room from the page, as an open keyboard does, until the focus goes to
something that takes no text (`src/browser/input/phoneKeyboard.ts`). Fields with
`inputmode="none"`, `readonly` or `virtualkeyboardpolicy="manual"` take none, nor
does a page that takes the focus as it loads. Nothing is drawn, and text goes in
at once as before. What the page sees follows its viewport tag, as
[Chrome on Android does](https://developer.chrome.com/blog/viewport-resize-behavior).
Measured on Chrome 159 with a Pixel 7 (839 high, keyboard 300):

| `interactive-widget` | `visualViewport.height` | `innerHeight`, layout, `100vh`, fixed bars | Events | By |
|---|---|---|---|---|
| `resizes-visual`, or none | 539 | 839 | `visualViewport` resize | script |
| `resizes-content` | 539 | 539 | both resize events | Chrome |
| `overlays-content`, or `virtualKeyboard.overlaysContent` | 839 | 839 | `geometrychange`; `env(keyboard-inset-height)` is 300 | Chrome |

Chrome has no control on a computer that makes the visual viewport alone smaller.
Tried on 159: `setDeviceMetricsOverride` with a smaller height changes the layout
too; its `viewport` and `dontSetVisibleSize`, `setVisibleSize`, the window bounds
and the safe area change nothing a page can read; a height added to the page's own
viewport tag keeps the layout but moves `innerHeight` and fixed bars; a negative
`setSmallViewportHeightDifferenceOverride` does the same and can crash the tab. So
for the default, `height`, `offsetTop` and `pageTop` of `visualViewport` are answered
by a script while the field has the focus, and put back afterwards.

This differs from a phone: the resize event of the default comes from a script
(`isTrusted` is false) and arrives at once, without the animation. Pictures and the live
view show the whole page, also what a keyboard would cover. The heights are rows of
the phone table, 300 and 200 CSS pixels for the Pixel 7 in portrait and landscape,
290 and 190 for the Pixel 5: plausible values, not recordings. `"keyboard": 260` in
the profile's `device` sets another one, `0` none.

A target under the keyboard is scrolled into view, or the visible part is moved over
the page, as a finger does. Where neither can help, the keyboard is put away: the
reply says `keyboard: "closed, because it lay over the target"`, the field keeps the
focus, and the next text brings the keyboard back. A person who takes over uses the
keyboard of their own device: a field they tap takes no room.

The loopback doctor reads the browser's original window position getters,
including screenLeft and screenTop. Negative positions can be legitimate on
other monitors. It compares every client hint across the page, iframe and
dedicated, shared and service workers. Missing or uniformly empty results are
not verified. The browser itself fetches a service worker's script, so its
headers come from start options (`browserOwnedSwitches`); a difference appears
as a separate warning. Document request differences still fail the request
parity check.

Reproduce with `node --import tsx --test tests/issue_181_regression.test.ts`,
`node --import tsx tests/phone_runtime_e2e.ts --idle` and
`node --import tsx tests/phone_window_e2e.ts` using a local browser and Electron.
