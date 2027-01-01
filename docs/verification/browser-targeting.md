# Browser target accuracy

Use this check when changing how the agent chooses and presses controls. It
measures two paths. The agent-browser fixture goes through the runtime, tool
router, page observation and script tool. The Chrome driver fixture calls the
driver directly. Compare each path with its own baseline.

## Run on a disposable profile

In each checkout, follow the [development setup](../../CONTRIBUTING.md#dev-setup)
and add `--frozen-lockfile` to the dependency installation command.
Use the same Chrome executable in both checkouts. On Linux, point to the browser
binary itself if the distribution's wrapper depends on the usual login environment.

```sh
export OMB_CDP_CHROME=/opt/google/chrome/chrome
export AGENT_BROWSER_EXECUTABLE_PATH="$OMB_CDP_CHROME"
export OMB_CDP_E2E=1
export OMB_UI_E2E=1

pnpm exec vitest run server/browser/cdp/s4-targets.e2e.test.ts \
  server/browser/cdp/s4-actions.e2e.test.ts scripts/testing/browser-input.e2e.test.ts \
  scripts/testing/browser-script.e2e.test.ts server/browser/egress/gate.test.ts \
  server/browser/pane/pane.test.ts --maxWorkers=1
pnpm --silent bench:agent-browser-targets 3 all > agent.json
pnpm --silent bench:browser-targets 3 500 all > chrome.json
```

The first agent-browser run can download the repository's pinned binary. Set
`OMB_AGENT_BROWSER_PATH` to a matching binary to use one already installed.
Each command launches a fresh browser with a temporary home or profile, hosts
its own pages on loopback and cleans up on exit. No logged-in browser, model
key or live site is needed.

The first argument sets the number of rounds. The final argument selects
`targets`, `controls`, `mutations`, `records` or `all`. The Chrome driver's
middle argument sets the action timeout in milliseconds. The short 500 ms
budget keeps repeated checks of blocked controls inexpensive. Separately run
`pnpm --silent bench:browser-targets 1 15000 all` to exercise the production
timeout. The agent-browser fixture uses its regular action timeout.

Both scripts write one JSON document to standard output. A failed scenario
makes the process exit with status 1 **after** it writes the results. Keep
that file. A missing or incomplete file is a harness failure.

## Check page readiness and control identity

On a connected local browser, time the two setup replies (`tab_list` and
`cdp_url`) against the first snapshot. A large snapshot can delay one of
the replies. Give either command a chance to answer first, with an 8 ms
timer if both are blocked. Test each order, a blocked pair and a cancelled
turn. Cancellation before the snapshot must prevent it from being sent.
Repeat for an explicit snapshot. Measure the full tool call so the setup
wait counts in the result.

The integration tests cover pages that finish loading while the first snapshot
is in flight. They check the controls returned by the open call, the number of
requests for the document and the first trusted press. A delayed page can
need one more snapshot. A repeat navigation would risk running the page's
startup actions twice.

Add a page with a frame, a slow image and a button created on load. Hold
the first frame lookup reply until the page finishes loading. The first
snapshot should contain the frame's button. The returned view must also
include the newly added button. Check a trusted click and one document
request. Repeat with a page that has no buttons outside the frame in its
first view. Use a page that has finished loading as the single-snapshot
control.

Also insert a dialog with a field after the first snapshot. Give it the same
accessible name as a field in the background. Fill the dialog field by its
new reference, then check both values. Repeat with the dialog already visible
and with it hidden. A nonmodal dialog that is already present should need
only one snapshot. A native modal can hide an identically named background
field from the accessibility tree. In that case allow one extra snapshot
and check that the page was requested only once.

Use an open popover and a dialog with multiple role tokens. Include a
popover inside an open shadow root and one with the control in a nested
component. Repeat with the panel closed, hidden, inert or already present.
A late visible control should trigger a second snapshot before the tool
returns. Check the actual recipient of the first press and the request count.

Place the field inside a closed shadow root, then open a native modal around
it. Repeat with the dialog itself inside a closed component. Give the host a
tab index and leave a field with the same name on the page behind the modal.
Include a custom textbox, a select menu and an editable button in the
background. Verify the actual input event inside the component, reject a
changed record and confirm that a fresh reference works.

Test the deadline with a script that runs after parsing, a parser-blocking
script, an image, and a navigation away. When a visible document has finished
parsing and is waiting for DOMContentLoaded, recovery normally waits up to
15 seconds after the navigation timeout. It checks the remaining call budget
and whether the person took over between waits. A recovered open must retain
its timeout warning.

Test two different same-origin classic scripts. Let one respond successfully
and hold the other before the body or defer it until after parsing. Recovery
can then wait up to 30 seconds in total for the document. Release the second
script after 17 seconds, then repeat near the deadline. Check the **final**
button, one request per resource and a trusted click. Keep the script stuck
in another run and report the cost of the longer wait. A failed response,
an async script, a third-party script, an inert script or a duplicate URL
alone should not trigger it. Test a short call budget and a change of page
during the extra wait. Check that the next page can still receive input.

Delay a parser-blocking script and a deferred script on the same page. Start
recovery while the document is painted but still parsing. Check that the
deferred script's final control is available when parsing progresses. Compare
with a lone script that blocks the parser past five seconds. When holding an
asset on a public page, measure its release from the document commit. Record
the commit time, the arrival of the response and the actual time held.

For a navigation that stalls before the response arrives, delay the response
headers separately from a slow stylesheet, script or image. Test a second
navigation to the same URL, a different active tab, a new document taking
over, a short remaining budget and a first page that never responds. The
local agent can wait up to 15 seconds for a pending navigation to reach the
requested URL, then apply the document limits above. These waits
share the tool's remaining budget. Include time spent waiting for actions
that never become possible. Verify the original tab, the document start
time, one request, a usable first reference and a working follow-up page.
Check for a timeout warning after a successful recovery.

The action tests change the value submitted by a button, the option behind a
checkbox or radio, and the panel controlled by a tab. A reference captured
before one of these changes should fail without a press. The pane tests check
that each selector lookup uses the isolated context created for its own tab.

Repeat a caption in different named groups, then recycle the original
element for a new record. Include a header inside a formatted table cell,
a form whose owner changes, an expanding control linked to a different panel
and a link that becomes a download. Check a new reference after each refusal.
Unrelated text, whitespace and a change of expanded state alone should not
invalidate the target.

Change a link or form destination during pointer-down, mouse-down and
pointer-up. The initial press has already reached the page in these tests.
Check that the page receives no click, that the tool reports a partial press
and that the action does not run twice. A disclosure that attaches its first
panel as it expands should still get its click. Keep these cases separate from
refusals before any input was sent. Hold the release for 400 ms and separately
delay reading the result for 400 ms. Both should report the change. Also
include slow handlers that leave the destination unchanged.

A link with `display: contents` has no box of its own. Check the text, an
icon and a wrapped caption as separate targets. Include a partial cover and
an offscreen link in a scrollable panel. A nested button that fills the
link should receive no input when the link is requested.

Check both a label inside a card and a card inside a label. A label can
forward a second trusted click to its associated control. Verify the
checkbox state and all recipients, even when the first click looks correct.
When a custom checkbox, radio or switch represents a native choice, verify
that it changes the matching input exactly once. Repeat after changing the
input's label, value or form.

A button can occupy the whole area of a link. Include an ordinary button
with the same caption and another with its own submit action, popover or
JavaScript handler. The local driver checks [listeners on the button](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/DOMDebugger.pdl)
before pressing through it. If the actions could differ, the link should
receive no press. A separate request for the button should still work.
A handler can record analytics alone. The browser cannot infer its purpose,
so a listener can cause a conservative refusal.

For controls that move on pointer entry, record the control's bounds at
pointer-down and click. Verify both the target and its final position.
Include delayed, stepped and slow-start transitions. Also animate a container
around a stationary button. Compare the extra wait on that button separately
from time spent following a moving target.

Move the requested control after the browser measures it and before the
driver looks up the node. Try a 0.72 pixel shift, a new line above a link
and an exchange of positions between two identical buttons. Repeat in a
frame from the same site and one from another site. Check the recipient of
each trusted event. The original should get exactly one press and click.
Remove it, change its label or redirect its form in a separate trial. Even
when the other button takes its place, neither should receive a press.
Count extra position reads separately from input events.

Also check open and closed shadow roots. Repeat the same action after a
fresh snapshot to confirm that a valid control still works. The fixtures
include a changed destination, a new form or panel, a replacement button,
hidden controls with the same role, and nested components that expose their
outer host to the page's event listener. Verify the event inside the component
as well as the tool result. A click reported as blocked after reaching the
intended control could prompt an unsafe retry.

For same-site and cross-site frames, replace the button or change the form
destination after capturing a reference. Check inside the frame for both
pointer-down and click. Neither event should fire until a fresh reference is
used. Also move two frames with identical titles and button labels. Only the
frame identified in the snapshot should receive a press.

Repeat the replacement while the tool is finishing a page open and while it
is finishing an explicit snapshot. In the isolated fixture, intercept the
start of `BrowserSteps.after`, make the page change the control and wait for
the page to acknowledge the change. Include a closed shadow root where the
form submits to a different path without changing the button label. Check
the original reference, the absence of unintended input and a successful
action with a new reference. Also change frame controls during the last
dialog check and verify which document receives each press.

Repeat with a closed component in a cross-site frame. Change the form
destination while the first document index is returning. Keep the button,
its name and its role unchanged. Check the submitted path in the frame.
The old reference must stop, then a new one must submit exactly once.
Include a stable page and a frame that also has matching controls outside
the component. The browser can still change between the initial snapshot
and indexing. Vary the timing and count missed changes separately.

Hold a reply on each side of the snapshot. First let a form's name and
destination change before the engine reads it. The returned reference should
work on the first attempt. Then let only the destination change after the
read. The old reference should stop before sending any input. A new reference
should work once. Match each case with an unchanged control and the same
delay. Count unnecessary refusals as losses, even when a retry works.

Run those checks on a page and in embedded documents. Include text fields,
image and SVG labels, nearby dropdowns, a long list before the target and an
unrelated field renamed at the same time. Reload a frame while keeping its
owner. Check which form actually receives each press or edit.

Put 600 buttons before a form. Change its button's name and destination before
the engine reads the page. The new name should work on the first attempt.
Repeat with just a destination change after the read. Require a fresh
snapshot before accepting the new action. Compare the number of document
scans on unchanged lists of 125, 550 and 1,100 controls.

Nest the control two to four levels deep. Include same-origin documents,
cross-site documents, alternating origins, identical frame titles and many
siblings. Check the full event list and the final input separately. A field
may show the right value even if it received an extra empty input first.
Count the number of calls to Chrome and the time for opening and acting
separately. Keep the ordinary timing samples free of the deliberate hold.

After the pointer moves, cover the control inside an intermediate document
just before sending the press. Repeat with a scaled and rotated parent.
Observe the cover, the intended control and the result of the call. Neither
element should receive a press or a click. Check these events separately.
With two rotated parents, Chrome can give a fractional coordinate for
pointer-down and a whole number for the matching click. Verify that the
action works once after the cover is removed. Then cover different parts
of the same control at two levels and leave one edge clear. That edge must
still work.

Repeat with a button in every sibling document. Place the target last with
12, 13, 16 and 24 frames. Record frame setup commands, the first edit and
the first press. Change the form destination after a successful action.
The old reference should stop even when every frame has a visible control.

While filling a field, have a cross-site child select a different text field
and immediately blur it before the window gains focus. Check the child's
selection change, the trusted input events in each document and both final
values. A reported refusal still counts as a wrong edit if the other field
changed. Compare with an ordinary fill and an intentional transfer of focus
after the intended field has received its edit.

Check late presses with two separate recorders. A capture listener already
registered on the window can see an attempted press before the guard. Record
that aim separately from events that reach the document or the button. A
blocked delivery does not guarantee that an earlier listener had no effect.

Delay dispatch for 380 ms after the final position check. Leave the target
unchanged in one case and put a different button over it in another. The
unchanged action should work and the cover should receive no input. Cancel a
press before dispatch and click the new control directly. Check that it can
receive this independent press. Repeat on the main page and in a frame.

Inside a frame, have pointer entry start a short timer. Wait for it to update
the page before accepting a trusted click. Repeat with a timer that changes
the button to a different action. Slow the page timer and the browser check
together in a disposable frame. A repaint can happen before either timer.
Record early presses even if the intended button was still present.

The network tests distinguish a connection that never answers from a long
response on an established connection. The default ten-second deadline applies
only while connecting. Tests with an explicit connection budget use that budget.

## Check fills and clears

Exercise both a CSS selector and a saved reference. Give two controls
different starting values, then have the first control advance focus after
input. Verify which control received each trusted input, the final values,
and whether the action reported success. A single replacement should leave
the second control untouched even when a handler selects its contents.
Also test a field that formats input, a character limit, a placeholder that
disappears on focus, and a field that deliberately cancels an edit.

Repeat after reusing a row, moving a field between forms and changing the
name of the data it submits. Try the change before focus, on focus and
during `beforeinput`. A fresh reference on the new record must still work.
Check open and closed components, same-site and cross-site frames, and
focus transfers followed immediately by blur. Use synthetic data. Inspect
the resulting tree for masked values and count individual `DOM.resolveNode`
calls when testing large forms.

Track normal edits, expected refusals and races separately. A race can end
in a completed edit to the exact field or a refusal with both controls
unchanged and zero input events. Report how often a former completion
became a refusal even when it meets this safety condition. A reported
success with the wrong value fails the check. Key-by-key typing, date
pickers, custom widgets and remote sessions have their own input paths.
Keep their checks separate from text replacement in a local browser.

## Compare a change

Prepare two checkouts, each with its lockfile installed. To measure an older
revision that lacks this harness, copy only these five files from the checkout
under test into the baseline, preserving their paths.

- `scripts/bench-agent-browser-targets.ts`
- `scripts/bench-browser-targets.ts`
- `scripts/testing/agent-browser-fixture.ts`
- `scripts/testing/agent-target-cases.ts`
- `server/browser/cdp/testing/target-cases.ts`

Use the same machine, Node version, executables, suite, rounds and timeouts.
Run one version at a time. Each invocation opens a fresh browser, warms it
up, then alternates forward and reverse case order. Alternate which version
goes first across pairs of invocations. Without the new package scripts on
the older revision, run the entry points directly on **both** checkouts.

```sh
node --experimental-strip-types scripts/bench-agent-browser-targets.ts 3 all > agent-01.json
node --experimental-strip-types scripts/bench-browser-targets.ts 3 500 all > chrome-01.json
```

Give the comparison command the baseline file first for every pair, regardless
of execution order. Use separate comparisons for the two engines.

```sh
node --experimental-strip-types scripts/compare-browser-targets.ts \
  base/agent-01.json candidate/agent-01.json \
  base/agent-02.json candidate/agent-02.json
```

The comparison rejects mismatched case orders, expectations, timeouts or
trial counts. Each sample must have a nonnegative finite action time and
exactly one observation time. Use the same observation clock for every trial
in the report. It exits with status 1 for a previously passing trial that fails or
a new wrong target. A gain elsewhere does not cancel a loss. Inspect the
individual samples for failures that persist on both versions. Time alone
does not change the exit status.

## Read the evidence

The fixture marks the intended control and each distractor. It captures the
first trusted pointer-down at the window (`aim`), then records the pointer-down
and click at the document. A wrong aim counts even if a later event handler
stops delivery. The fixture explicitly accounts for double-clicks and label
activation. For hover it checks pointer entry. A refusal requires the expected
failure with no press. Missing references, unexpected exceptions and timeouts
are not successful refusals.

Pair samples by session, round and name. Separate successful actions from
correct refusals. The speed comparison uses only positive cases that worked
on **both** versions in every measured round. Use the median for a typical
call and the nearest-rank 95th percentile for slower calls. `totalMs` adds
`actionMs` to the agent runtime's navigation and snapshot time (`openMs`), or
to the Chrome driver's `snapshotMs`. A negative time delta is faster.

For each timing group, `paired` counts faster, slower and tied trials. Its
`medianDelta` is the median of the individual changes in milliseconds. The
`p50.delta` is the difference between the two overall medians. For example,
if times of 1, 50 and 100 ms became 51, 49 and 99 ms, two trials improved
by 1 ms each. The overall median rose by 1 ms. Report both changes with the
number of comparable pairs. Keep timeouts, refusals and lost actions visible
when explaining why a pair did not enter the speed comparison.

These cases deliberately include difficult pages. They test the browser
implementation once given a specific target. Model selection of a target,
user account state and live-site reliability require separate evaluation.

## Check public pages separately

Choose signed-out pages and reversible actions before testing. Write down the
expected control, its initial state and the state that proves the action
worked. Record whether it appeared in the initial view, how many additional
snapshots were needed and which element actually received input. For navigation
across origins, verify the destination and record when the original page's
event log was unavailable.

Alternate which version opens each page first. Count blocked pages, timeouts,
missing controls and steps that could not be reached. Compare timings on
matched successes and separately report all attempts, including failures.
Report the number of faster and slower pairs and the median of the paired
differences. This median can differ from the difference between two pooled
medians, especially when the sample includes a few slow sites.

Use a local fixture with empty and populated diagnostics, including failed
requests. Only after reading the console, errors and requests can the local
browser start both clears together. Check that the next message appears
exactly once. In the remote path verify that the console clear finishes
before the request clear starts.

For a successful unrecorded local open or snapshot, hold the page details
reply and check that the diagnostic reads have started. Establish the
diagnostic cursor with an earlier read. Release the reply with a new
site and verify that first-party failures are attributed to that site.
Use both a missing script and a missing image. The error summary should
include the script and suppress the image. Check console errors and uncaught
errors on the next open for omissions or repeated reports. Repeat with
recording enabled and with the remote transport to check command ordering.

To isolate snapshot speed, load the page once in a fresh signed-out profile.
Alternate which implementation reads it first. Give each call its own
reference table, then compare the printed trees and the Chrome node IDs behind
the references. Keep public page contents out of the results by comparing
fingerprints in memory. Report identical pairs, mismatches, failed reads and
truncated trees alongside elapsed time. Check native select menus, custom
options and masked values on controlled pages as well.
