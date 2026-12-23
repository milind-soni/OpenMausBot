---
name: app-remotes
description: "Build an easier interface for a desktop app on the person's own shared computer: a page shown with show_html whose buttons, drawings and gestures run saved workflows in the real app, out of sight. Use when the person wants a simpler version of an app (Blender, Excel, a music or design app, one with no API), a remote for it, or a page that works an app for them."
---

# An easier interface over a real app

You make two things: a page the person uses, and workflows that work the real app on the computer they share with you.
The page never touches the app. A control names its workflow, `data-run="draw-room"`, and the saved workflow does it, with
no turn of yours in between.

## Design the page around what they want to do

- **Any layout you like.** Draw the room, drag the light, type the change: never copy the app's own menus.
- **One control can stand for one intention,** even when it changes ten settings in the app.
- **Controls stay where they are** once the person has used them. Add beside them when you replace the page.
- **One app, one page.** Name the page after the app ("Room", "Mail"): that name is its button in the panel, where the
  person switches between apps.
- **Say what happened, where they are looking.** Give each control a place for its answer. A failure stays on the page in
  plain words, and a change is never shown as done before the run says so.

## 1. Learn the app first

If the app has an API, a connected app or a command that does the job, that is surer than its screen: offer to do it that way
in the chat, since a page's workflows can only work the screen. Otherwise use `shared_computer` to open the app and do the job once yourself. Note the exact names of the buttons and fields, and
what on screen proves the job is done. If the app draws its controls itself and lists no names, say so: a workflow can only
click fixed points there, which breaks when the window changes.

## 2. Save each workflow as a skill

Call `skill_manage` with `action: "create"`. The skill's name is the workflow's name (small letters, digits, dashes). Its
program goes in `references`: `[{ "path": "references/computer.md", "content": "…" }]`:

````markdown
computer: Studio Mac

```js
await computer.open("Calculator");
await computer.press({ app: "Calculator", keys: "escape" });
for (const digit of String(args.w)) await computer.click({ app: "Calculator", role: "button", name: digit });
await computer.click({ app: "Calculator", role: "button", name: "Multiply" });
for (const digit of String(args.h)) await computer.click({ app: "Calculator", role: "button", name: digit });
await computer.click({ app: "Calculator", role: "button", name: "Equals" });
await computer.check({ app: "Calculator", role: "text", text: String(args.w * args.h) });
return { area: args.w * args.h };
```
````

- `computer:` names which computer; leave it out when the person shares only one.
- `confirm:` followed by a question marks a workflow that sends, pays, posts or deletes. A page can't run one yet: do that
  part yourself in the chat, after asking.

The program can use only these, each taking an object with `app`, and `window` (part of a title) when it matters:

- `computer.open("App")`: opens it, or finds it open.
- `computer.click({ app, role, name, nth? })`, or `at: [x, y]` in the window when nothing has a name.
- `computer.type({ app, text, role?, name? })` and `computer.set({ app, role, name, value })` for a field.
- `computer.press({ app, keys: "cmd+s" })`.
- `computer.drag({ app, from: [x, y], to: [x, y] })`: takes the mouse, so it waits until nobody is using that computer.
- `computer.read({ app, role?, name?, text? })`: a list of `{ role, name, value }`.
- `computer.waitFor({ app, …, gone?, timeoutMs? })` and `computer.check({ app, …, gone?, timeoutMs? })`.
- `computer.sleep(ms)`: only when there is nothing to wait for.

**End every workflow with a `check` of something the app shows only when the job worked.** Without it the page can't tell.
Start from a known state (clear the field, open the right window), since the last run may have stopped half way.
Check `args` before using them. A run has 2 minutes.

## 3. Bind the page's controls to the workflows

Write any layout, and put the workflow on the control. MausBot does the rest: it collects the values, drops a second click
while one runs, and says "Working…", the answer or the failure.

```html
<label>Width <input name="w" type="number" value="4" min="1" required></label>
<label>Height <input name="h" type="number" value="5" min="1" required></label>
<button data-run="draw-room" data-with="w h" data-into="#note" data-done="{area} m²">Draw the room</button>
<p id="note"></p>
```

- `data-run="workflow"` goes on anything: a button, a shape in an SVG, a card (they run on click), a form (on submit), or a
  slider, checkbox or list (when it changes).
- `data-with="w h"` sends those fields, by `name` or `id`. A form sends all its own fields, and a field its own value.
  Numbers arrive as numbers and checkboxes as true or false.
- `data-args='{"preset":"evening"}'` sends values that never change: ten buttons can share one workflow.
- `data-into="#note"` is where to say how it went, a sentence or two when it fails, so give it room; `data-working` and `data-done` are the words, and `{area}` is taken from
  what the workflow returned.
- The control and that place get `data-state`: `working`, `done`, `unchecked` or `failed`. Style them with it. `unchecked`
  means the program ended without a `check`, so nothing proves the app did it.
- Every change also fires a `mausbot:run` event (`event.detail` has `workflow`, `state`, `text`, `result`, `error`).

For a drawing, a drag or a gesture, call it from your own script instead, after the person has clicked or dragged:
`const { result, checked } = await mausbot.run("draw-room", { points })`. It rejects with a plain sentence when the run
fails. Call it straight from the click or the end of the drag: a run that starts on its own, on load, on a timer or after a
slow wait, is refused. Only names written in the page's HTML as `data-run` are known by themselves: for a name that appears only in a script,
pass `uses: ["run:draw-room"]` to `show_html`.

A page can run at most 16 workflows, and runs on one computer wait their turn. The page opens beside the chat, where that
computer's screen is shown, at about 400 px wide, and the person can expand it to the whole window: fit both.

## 4. Change it when they ask

Under the page the person can type a change ("let me turn the room"). It reaches you with the page's app_id. Call `show_html`
with that `app_id`, never a new page, so it changes in place. Add the workflow a new control needs first. A replaced page
starts over, so keep what the person set with `uses: ["state"]` and `mausbot.state`, and put it back when the page opens.
Answer in one short sentence: it shows above the line they typed in.

Tell the person which computer it uses and what each control does there. Ask them to try each control once, and fix the
workflow, not the page, when a run fails.
