# Show and tell delivery and picture checks

Run from a checkout with dependencies installed. Every server mutation goes to a
fresh `launchVerificationServer` fixture with a temporary home and fake engine.
The renderer uses a synthetic screenshot and a bridge stand-in; it never records
the desktop or opens the microphone.

```sh
pnpm exec vitest run src/components/point/PointPopup.test.ts src/components/point/PointPopup.lifecycle.test.ts src/lib/browser-picks.capture.test.ts src/lib/browser-picks.recording.test.ts src/lib/point-chat.test.ts src/lib/point-delivery.test.ts src/lib/point-picture.test.ts server/pointed-screen.test.ts server/pointed-demonstration.test.ts server/routes/bot-messages-apps.test.ts server/routes/tasks-quiet.test.ts electron/point-protocol.test.mjs
OMB_VITEST_E2E=all OMB_VITEST_SKIP='' pnpm exec vitest run scripts/testing/point-and-tell.e2e.test.ts
node --test electron/point-main.node-test.mjs electron/point-route.node-test.mjs electron/point-voice.node-test.mjs electron/point-recording.node-test.mjs
swift test --package-path native/pointer
node --experimental-strip-types scripts/verify-point-and-tell.ts
```

The targeted tests cover:

- Screenshot readiness, its ten-second failure deadline, repeated captures and
  object URL release on replacement, removal and reset.
- The recipient staying fixed while a task is created or a send is retried;
  a definite rejection allowing edits again.
- Stable message and attachment identities after a lost response. The real-server
  simulation accepts the first message and loses its HTTP response, then retries
  through `sendPoint`: exactly one user turn executes. An intentional new request
  executes separately.
- A fresh event stream without replay recovering the reply and finished status
  from the server; unrelated frames preserving the existing transcript array.
- Stop naming this popup's thread and observed turn.
- Voice arriving before a capture, in the same render batch, and during main-window
  fallback; a repeated main-composer pick receiving its new picture and words.
- Late main-window acknowledgements dropping the duplicate chip even after picture
  delivery. Consumed captures disappearing from the replay buffer without dropping
  a newer capture still travelling to the renderer.
- Voice permission and download failures, with cancellation remaining quiet and
  temporary recordings removed.
- Recordings: the timeline's caps (200 steps of 200 characters, 4,000 characters
  of narration, 10 frames), password typing kept as "(hidden)" in the helper,
  Electron and the server, no frame taken while a password field has the keys,
  files read only from inside the recording's own folder and deleted once read,
  narration left out when no local model is installed or the mic is refused or
  taken, routing to the message box or the input, step removal taking its frame,
  and a send carrying only the frames it attached.
- Areas (⌃⌥⌘): the keys going down together or Command joining a ⌃⌥ hold, a
  key or the talk shortcut cancelling quietly, a box kept on the display it
  began on and a box under 8 points being no box, the helper's line parsed with
  the box as the picture crop, the chip named as an area with no whole-screen
  choice, two areas over one element kept apart, the server's records line, and
  the app's message box taking the area's picture as it came.
- Point at something in the app's menu: offered only while Show and tell
  runs, built again as it comes and goes, and asking the helper for the
  crosshair without the keys.

The Electron fixture mounts the production popup in StrictMode, uses the real
fixture API and fake-engine reply, and verifies Midnight and Daylight at 1440 and
390 pixels. It opens the picture preview, checks keyboard focus and Escape focus
return, selects Around selection, sends, and checks the bot reply and release of
consumed pictures. The server's recorded prompt must contain the crop coordinates.
A decoded production crop must measure 440 × 370 pixels from a 1440 × 900 picture.

Evidence is written to `.omb-scratch/point-verification/`. The command prints the
persistent server log path; the integration test writes its HTTP/transcript evidence
beside its own fixture log before cleaning up its temporary data.

## Recorded comparison

Captured on 2026-12-13 on macOS. Before images use main `41c58db1d2`; after images
use the changes in this PR. Both use the same synthetic picture and actual popup.

| Midnight before | Midnight after |
| --- | --- |
| ![Before](evidence/point-and-tell/before-midnight-390.png) | ![After](evidence/point-and-tell/after-midnight-390.png) |

| Daylight before | Daylight after |
| --- | --- |
| ![Before](evidence/point-and-tell/before-daylight-390.png) | ![After](evidence/point-and-tell/after-daylight-390.png) |

| Midnight crop preview | Daylight crop preview |
| --- | --- |
| ![Crop](evidence/point-and-tell/after-midnight-crop.png) | ![Crop](evidence/point-and-tell/after-daylight-crop.png) |

[Measured fixture results](evidence/point-and-tell/results.json): the full JPEG was
15,277 bytes and the selected crop 6,529 bytes, a 57.3% reduction for this synthetic
image. This is not a general speed or cloud-cost benchmark. Whole screen remains
the default and is now labelled explicitly; cropping is chosen per picture.
Capture replay is bounded to 32 entries and releases consumed pictures. Bot-list
reads share an in-flight request and a 30-second cache within an opening. Recovery
polling runs only while working or disconnected, every five seconds.

These checks do not prove physical shortcut timing, microphone quality, macOS
permission prompts, or a signed desktop installation. Check those on a disposable
packaged desktop profile before release. No live account or user data is used here.
