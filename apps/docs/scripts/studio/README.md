# The docs studio

Every picture on the site is the real app, running on made-up data with a fake AI. Nothing here reads `~/.openmausbot`, signs in anywhere or costs money.

```sh
node apps/docs/scripts/studio/chrome.mjs         # headless Chrome that can reach only this computer (CHROME=path to pick one)
apps/docs/scripts/studio/restart.sh              # the app with the story in it; run it again for a clean start
node apps/docs/scripts/studio/shots.mjs          # every picture, light and dark; or name a few: shots.mjs inbox approval-card
node apps/docs/scripts/studio/clips.mjs          # every clip, or name a few (needs ffmpeg)
node apps/docs/scripts/studio/terminal.mjs       # every picture of the terminal, or name a few (needs vhs, no Chrome)
kill -INT <pid from .omb-scratch/studio/handle.json>    # stop it
```

The first start builds the app's page once (`app.mjs`), which takes a minute or two; later starts take seconds. After a change in `src/` it builds again. `DEV=1` serves the source instead, which `faces.mjs` needs.

`CDP_PORT=9378` in front of these uses another Chrome, so two people can take pictures at once. `STUDIO=name` in front of any of these keeps a second studio with its own data. Pictures land in `docs/screenshots/site/NAME-{light,dark}.webp`, their sizes in `apps/docs/content/shots.json`, and a page shows one with `<Shot name="NAME" alt="…" />`.

## Add or change a picture

1. Find the screen. `node try.mjs look 'name=Scout' 'wait=400' 'name=Bot settings'` presses things, saves `.omb-scratch/studio/try/look.png` and lists what can be pressed next.
2. Describe it in `pictures/AREA.mjs`:

```js
export const PICTURES = {
  inbox: { width: 1180, height: 760, steps: ['name=Inbox', 'wait=900'], crop: 'main' },
};
```

3. `node shots.mjs inbox`, then look at both files.

| Field | |
|---|---|
| `steps` | a CSS selector, `name=` (a control's label) or `text=` clicks it. Also `hover=…`, `type=…`, `key=Enter`, `mod=k` (⌘K), `wait=ms`, `until=JS`, `js=JS`. |
| `width`, `height` | the window. Small windows make large, readable type. |
| `crop` | `'window'`, a selector, several selectors (the box around them all), or `{ x, y, width, height }`. `main` is the chat; `[role=dialog][aria-modal=true]` is a dialog. |
| `pad`, `inside` | space around the crop: a number or `[top, right, bottom, left]`. `inside: 'main'` stops it at that element's edge. |
| `marks` | named places in the picture (`{ crop, pad }` each), saved as percentages in `shots.json` for a demo to point at. |
| `once`, `note` | one picture instead of a light and a dark one, saved as `NAME.webp`; a function of the page whose answer is saved beside the size. |
| `before`, `after` | code around the picture: `send('Dev', 'Push it')`, `ask(…)`, `release(…)` from `ask.mjs`. |
| `advanced`, `query`, `url`, `ready`, `storage`, `init` | Advanced mode; a query string; another page of the repo such as `/onboarding-preview.html` with `ready` saying when it is drawn; extra localStorage; code that runs in the page before its own. |

## Clips and faces

`CLIPS` in `pictures/AREA.mjs` describes a clip the same way; the pointer moves and types like a person. Clips are silent, about 15 seconds, and saved as `NAME-{light,dark}.mp4` with a still for readers who prefer less motion.

`faces.mjs` draws the maus in its ten colours and in steel, from the app's own component, for the pages and the share images.

## The story

`story.mjs` is what everyone sees: Ada's pottery studio, its bots, their chats. Keep it the only story. `script.mjs` is what the fake AI does when a message contains a phrase. `seeds/AREA.mjs` adds anything else a picture needs (`export async function fill({ api, bots, chief, room, dataDir, note })`), through the app's own API where there is one.

## What makes a picture good

- It shows one thing. Crop to it, and use a window small enough that its text stays readable in a column 736 px wide.
- It looks used, not staged and not empty: real words from the story, no lorem ipsum, no "test".
- No developer leftovers: no "Fixture", "127.0.0.1", "fake", error toasts, or half-loaded panels.
- Light and dark show the same moment.
