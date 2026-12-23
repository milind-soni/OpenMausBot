---
name: app-remotes
description: "Build an easier interface for a desktop app on the person's own shared computer: a page shown with show_html whose buttons, drawings and gestures run saved workflows in the real app, out of sight. Use when the person wants a simpler version of an app (Blender, Excel, a music or design app, one with no API), a remote for it, or a page that works an app for them."
---

# An easier interface over a real app

You make two things: a page the person uses, and workflows that work the real app on the computer they share with you.
The page never touches the app. It calls `await mausbot.run("draw-room", { w: 4, h: 5 })`, and the saved workflow does it,
with no turn of yours in between.

## Design the page around what they want to do

- **Any layout you like.** Draw the room, drag the light, type the change: never copy the app's own menus.
- **One control can stand for one intention,** even when it changes ten settings in the app.
- **Controls stay where they are** once the person has used them. Add beside them when you replace the page.
- **Show what is happening.** Say "Working…" while a run goes on, then what the app now shows, taken from the run's answer.
- **Show a failure as it is.** A run that fails rejects with a plain sentence: put it on the page. Never show the
  change as done.

## 1. Learn the app first

Use `shared_computer` to open the app and do the job once yourself. Note the exact names of the buttons and fields, and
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

## 3. Show the page

Pass `uses: ["run:draw-room"]` to `show_html`, one entry for each workflow, at most 16. A run starts only after the person
clicks, taps or drags in the page. `mausbot.run` answers `{ result, checked }`: what the program returned, and whether its
last action was checked. Runs on one computer wait their turn, so turn a control off while its run goes on.

```html
<button id="go">Work out the area</button><p id="note" role="status"></p>
<script>
const go = document.getElementById("go"), note = document.getElementById("note");
go.onclick = async () => {
  go.disabled = true; note.textContent = "Working…";
  try {
    const { result } = await mausbot.run("draw-room", { w: 4, h: 5 });
    note.textContent = `${result.area} m²`;
  } catch (error) { note.textContent = error.message; }
  go.disabled = false;
};
</script>
```

Tell the person which computer it uses and what each control does there. Ask them to try each control once, and fix the
workflow, not the page, when a run fails.
