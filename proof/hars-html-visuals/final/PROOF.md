# PROOF: pages in the reply (hars/html-visuals)

Ask `html-visuals`, the owner's words: "hope inline visualizing boy doesnt forget the t3 inline visualizations that i
think is html rendering idk it does it so beautifullyyy". It also serves `inline-viz-genui`: "yes, inline visualiztions
like T3 code and gen UI copilot kit and their openbot".

**Every page below was posted by a script, not chosen by a model.** `proof/hars-html-visuals/post.ts` opened a turn
on an isolated fixture (`scripts/control-omb.ts launch`, fake engine, temp data folder, ports 29390–29395). It then made
the same internal HTTP call the agents tool makes for `show_html`, using that turn's own token. The pages are in
`proof/hars-html-visuals/pages.ts`, written the way the guide tells a bot to write them. `shoot.ts` took the pictures in
a headless Chrome with a throwaway profile, against the real app UI (Vite on the fixture).

The bubble at the bottom of the thread is the fake engine's reply, which repeats the prompt ("reply to: …"). It is not
the person's message out of order.

## Pictures

| File | What it shows |
|---|---|
| `01-chart-in-reply-annotated.png` (+ `-midnight/-daylight-390/768/1440`) | Bar chart in the reply: the reply's width, the chat's background, no card, header or side padding; the frame is the page's own height (no inner scrollbar); a hover open button (always shown on touch) |
| `02-diagram-in-reply-*` | Funnel diagram, boxes on `--color-background-secondary`; wraps to two columns at 390 |
| `03-table-note-in-reply-*` | Table with a note: a page, not a markdown table, because of the note and alignment |
| `04-card-switch-off-*` | The same request with `features.inlinePages` off: today's card (title, footer, clipped preview), and the page as bots wrote it before the guide (its own white card and heading) |
| `05-open-large-*` | Open → the page pane that already exists, with its own close; no new pane or header button |
| `06-check-picture-dark-728.png`, `06-check-picture-light-390.png` | What the bot gets back from `show_html` `check: true`: its page drawn unshown, in the stock skin, at the reply's and a phone's width |
| `06-check-results.json` | The check's answers. Switch off: 400. Chart: height 256, no loop, quiet console (728 and 390). Script error: refused with "Uncaught ReferenceError: drawChart is not defined (line N)". `height:100%` chain: refused as a loop. `100vh` sent to `show_html`: refused with the reason before any row is written |
| `07-redraws.json` | Redraws of the three pages while the reply streamed on and ended: **0 mutations, 0 height changes, 0 remounts, 0 reloads** (turn open before the count, closed after) |
| `08-skin-follows-while-open-annotated.png` | The system turned light while the pages were open: the page restyled to Daylight; **same frame, 0 reloads** |

## Seen in the pictures, not from this branch

- OMB keeps at most three pages live (`APP_POOL_LIMITS.live`). With four pages in view, one shows "Open app" until it
  is pressed or scrolled to again. `shoot.ts` presses it before each shot, as a person would; `02-diagram-in-reply-
  annotated.png` still shows the table waiting. T3 has no such cap. Changing it is a speed decision for the perf
  branches.
- On touch, the open button is always visible at the page's top right and can sit over the page's own top-right text
  (`03-table-note-in-reply-midnight-390.png`, the "People" header).

## Needs the orchestrator: the real-model check

Run on an isolated instance with a real Claude model and `config.json` `"features": { "inlinePages": true }`:

> Draw me a diagram of our signup funnel: visit 10,000, sign up 1,200, activate 640, pay 180.

**A pass looks like this:**

1. The turn calls `show_html` with `check: true` first. The tool result is a picture plus "Ready to show: call
   show_html with the same page and height N", or "Not ready to show" with the reason.
2. If it was not ready, the bot fixes the page and checks again.
3. It then calls `show_html` with the same page. The row's payload has `"fit": true`.
4. The page sits in the reply on the chat's background: no outer card, background, border, heading or side padding,
   no inner scrollbar, and colours that follow the skin (switch Midnight ↔ Daylight).
5. The bot's text does not restate the page.

**A fail is any of these:** no check before showing; a page with its own card, background or heading; hard-coded
colours that stay the same in both skins; an inner scrollbar; a refused `vh` page shown anyway.

The 12-case eval (`evals/inline-pages/`, see ADOPTION.md) is the same check at scale, with `--off` to compare.

## Trying it by hand (the owner)

1. Quit OMB. In your data folder's `config.json`, add `"inlinePages": true` inside `"features"`, then start OMB.
2. In any bot's chat, ask: "Draw me a diagram of our signup funnel: visit 10,000, sign up 1,200, activate 640, pay 180."
3. The page should appear in the reply itself, as wide as the reply, with no box around it. Hover it: the open button
   at its top right opens it in the page pane. Press it again (or the pane's ×) to close.
4. Change the skin (Midnight ↔ Daylight) while it is on screen: the page changes colour without reloading.
5. Ask for "a chart of signups Jan to Jun: 120, 135, 160, 150, 190, 230": this should be a `show_widget` chart, not a
   page. "Which office has the most people?" should be a markdown table.
6. To turn it off, set `"inlinePages": false` (or remove it). Pages already shown stay in the reply (the look is saved
   on each page), and new ones go back to the card.
