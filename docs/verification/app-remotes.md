# Remotes: a page that works a real app

A bot can make an easier interface over a desktop app. The page names a saved workflow on each control, and a click runs
it on the computer the viewing person lends to MausBot:

```html
<button data-run="draw-room" data-with="w h" data-into="#note" data-done="{area} m²">Draw the room</button>
```

- `shared/app-frame/bindings.ts` is the layer in the page: `data-run`, `data-with`, `data-args`, `data-into`,
  `data-working`, `data-done`, and the `data-state` it sets.
- `server/page-workflows/` runs the workflow: a program with only `computer.*`, one lent-screen job for each action.
- `skills/app-remotes/SKILL.md` is what bots are taught. Its example is the program the check below runs.
- The page opens in the side panel's Screen tab, where a row switches between the screen and each app's easy version. It can
  expand over the chat, and the line under it asks the bot to change it.

## What a click allows

The host asks the browser whether the person clicked or typed in the page just now (`navigator.userActivation`), and phones pass
on the time of the last touch. This limits what a page's own script can start, and does not tie one click to one run:

- for about 5 seconds after a click (10 after a touch on a phone), a script can start any workflow the page declares, up to the
  page's limit on calls;
- a held press stays good for one run for 30 seconds, and the page is what reports the hold.

## With a pretend app

```sh
pnpm exec vitest run scripts/testing/remote-ui.e2e.test.ts
```

It runs when an agent-browser binary resolves, as in [Chat UI, driven headlessly](chat-ui.md). A lent computer with a
pretend calculator checks every action against the lent screen's own allow-list. Verify that:

- the card's **Open beside chat** opens the page under the Screen tab, in Simple and in Advanced;
- the row switches apps, and an easy version made while the screen shows takes its place;
- **Expand** gives the panel the chat's room, and **Show the chat** gives it back;
- a change typed under the page reaches the bot, and the bot's replacement shows in place;
- a real mouse click shows the area the calculator worked out, and only after the workflow's `check`;
- the first click in a page counts, straight from another page in the chat or after the page in use was replaced;
- a control held for longer than a click lasts still runs once when it is let go, and a script that runs a workflow well after
  the click is refused, with the app untouched;
- a workflow whose button is missing shows why in the page, and never "Done".

`OMB_UI_EVIDENCE_DIR` keeps `remote-open.png`, `remote-done.png`, `remote-failed.png`, `remote-expanded.png`,
`remote-changed.png`, `remote-screen.png` and `remote-advanced.png`.

## With this Mac's Calculator

Close Calculator first. The desktop app's real client and Cua Driver then work it in the background:

```sh
OMB_REMOTE_DRIVER=/Applications/CuaDriver.app/Contents/MacOS/cua-driver \
  pnpm exec vitest run scripts/testing/remote-ui.e2e.test.ts
```

What it looks like when it passes: the area, worked out by the real Calculator, after a real click in the panel; and the
tab row in Advanced, with the other apps to switch to.

![20 m² in the side panel, from the real Calculator](evidence/app-remotes/done.png)

![Expanded over the chat, with the line that asks for a change](evidence/app-remotes/expanded.png)

![The Screen tab in Advanced](evidence/app-remotes/advanced.png)

## Whose computer

Always the viewer's own: their signed-in session, or the desktop app's own window on a server only they use. A bot's shell
on the same machine, a phone through the companion, a guest and a room's page can't run a workflow
(`server/person-key.test.ts`, `server/routes/bot-page-runs.test.ts`, `server/chat-apps.test.ts`).

Not covered here: a second machine over Tailscale, a cloud VM, and workflows marked `confirm:`, which a page refuses.
