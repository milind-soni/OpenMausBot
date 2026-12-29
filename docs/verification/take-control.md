# Taking control of a bot's computer

Run the focused checks in disposable homes:

```sh
pnpm exec vitest run src/components/ComputerPanel.takeover.test.ts src/components/computer-takeover.test.ts src/components/ComputerPanel.simple.test.ts
pnpm exec vitest run server/computer-take-control.e2e.test.ts server/boat-desktop-link.test.ts server/container-computer.test.ts server/vps-computer.test.ts server/routes/desktop-viewer.test.ts
```

What happens to the bot's computer call under way, and to one waiting behind it,
is checked against a stand-in for Cua Driver:

```sh
pnpm exec vitest run server/mcp-bridge.stop.test.ts server/mcp-call-turns.test.ts server/mcp-call-watch.test.ts server/vps-computer-rpc.test.ts
```

On a Local VM or a VPS, Stop, the end of the turn and **Take control** end the
action under way. On "This computer" it runs to its end; only a waiting call is
dropped.

The panel checks mount the real `ComputerPanel` with its real control requests;
only the live desktop itself is a stand-in. They prove:

- On a Local VM or a VPS, **Take control** turns the panel's own picture into
  the live desktop at once. **Full screen** watches without taking control in
  Simple and Advanced modes; its separate **Take control** button opens the live
  desktop at full size. Nothing opens in another window or tab. The take carries
  this view's control lease.
- **Hand control back** releases the computer at once and the panel returns to
  watching.
- Closing the panel, leaving its Computer view, opening another conversation or
  closing the page gives back the hold this view took, with a keepalive request,
  and never a hold another device has.
- A hand-back from elsewhere ends the live view once it has lasted a second and
  a half; an out-of-order event does not end it.
- A desktop that never comes up gives the computer back and says so.
- Handing back a VPS also closes its viewer tunnel.
- A cloud computer's desktop is hosted by its provider, so it still opens in
  the app's viewer window. On plain web it opens in its own tab, cut off from
  the app; closing that tab gives the computer back, and a failed join closes it
  and gives the computer back.

The server checks run the real routes against a stub Boat relay that holds every
screen capture. They prove that a screen preview in flight never blocks taking
control or the desktop link, for a bot's own cloud computer, a team's shared one
and the Team map's take, while putting the computer to sleep still waits for the
capture, and two viewers share one capture. Each request for a desktop link is
bounded, so a provider that never answers cannot leave the bot waiting. A Local
VM or VPS desktop gets a process cap of 4096; one made under the old 512 cap is
raised in place once, and a cap someone chose stays.

## By hand, against a real Local VM

Use Docker on macOS or Linux and a server from source in a temporary home:
`HOME` and `OMB_DATA_DIR` in a new temporary folder, the fake engine in its
`config.json` with `localVm: { mode: "per-bot" }`, `OMB_STATIC_DIR` set to a
`pnpm exec vite build` output and `OMB_DEV_TRUST_LOCAL_BROWSER=1`. Give a bot
the Local VM, create its VM from the panel and send it a message so it works.

1. Press **Take control**. Within a fraction of a second the panel's picture
   becomes the live desktop and the label reads “You're in control”. Click into
   a window and type: the desktop answers, and the bot's computer calls wait.
2. Press **Full screen**: the same desktop fills the window. Type a line with the
   field at the top, then **Exit fullscreen**.
3. Press **Hand control back**: the bot's waiting call returns “The person has
   handed this computer back” and its next call goes through.
4. Take control again and close the panel, then again and close the page: the
   bot's next call goes through within a second each time.
5. Open a text editor in the VM. Point `FAKE_CLAUDE_TOOL_CALLS_FILE` in the fake
   engine's `environment` at a file with one long typing call:
   `[{"server":"computer","name":"type_text","input":{"text":"aaaa…","delay_ms":100,"delivery_mode":"foreground"}}]`
   with 300 letters in `text`. Send the bot a message. While it types, press
   **Take control**: within about a second no more letters come. Hand back, send
   another message and press **Stop** while it types: the same, and nothing of it
   goes on after the next message.

Remove the bot's VM container afterwards. This does not drive the packaged
Electron window or a provider-hosted cloud desktop.
