# RIPPLE: T3 Code's inline HTML renders into OMB's `show_html` (hars/html-visuals)

Source: `t3code` (MIT) at `aadf2c57`: `packages/shared/src/htmlRender.ts`, `apps/server/src/htmlRender/HtmlRender.ts`,
`apps/server/src/mcp/toolkits/html/tools.ts`, `apps/web/src/components/chat/HtmlRenderFrame.tsx`,
`apps/web/src/components/files/BrowserDocumentFrame.tsx`, `docs/user/html-renders.md`.
Target: OMB 0.1.195 (`base-20261205`, `7a003176a`).

## 1. Side by side: the same three pages, step by step

The pages: (a) a bar chart of six months, (b) a box-and-arrow diagram of four steps, (c) a five-row table with a
note under it.

| Step | T3 Code | OMB 0.1.195 | Difference the eye sees |
|---|---|---|---|
| **Words the bot reads** | `html_render`: "Show a finished HTML page (chart, diagram, mockup) inline in this thread, above your final reply. Do not announce or restate the page." plus the layout guide (frame = reply width on the thread background; html, body and outer element have **no background, no outer card, border, banner title or side padding**; a box that needs a background gets 16px padding and the radius; charts get fixed pixel heights; no `vh`, no `height:100%` on html/body) and the theme guide (≈30 named variables incl. `--chart-1..6`, `--success`, `--warning`). | `show_html`: "a small self-contained web page … a mini app, a game, a chart …". Theme: four variables (`--color-text-primary`, `--color-background-primary`, `--color-border-primary`, `--font-sans`). Nothing on layout, background, padding, title or height. | **1. Bot pages in OMB draw their own card**: a filled panel with a border and an `<h1>` title inside a card that already has a title, so a page reads as a box in a box. **2. Colours are guessed**: with no chart palette or status colours named, bots hard-code `#3b82f6` blues that do not follow the skin. |
| **Check before it is shown** | `html_preview` first: renders the page in headless Chromium at 728px (or 390), returns a PNG, `contentHeight`, console output and missing images. The bot sees its own page and fixes it. Publishing rejects `vh`/`vb`/`vmax` with the reason ("the frame grows to fit the page, so a size that follows the viewport makes it grow again and again"). | None. The page is shown as sent. A script error or a `100vh` page is found by the person. | **3. Broken or clipped pages reach the person** (blank chart from a script error; a page that keeps the 520px start height or grows). |
| **How the frame is sized** | Frame height = the page's own reported content height (bootstrap posts `size-changed` from a ResizeObserver), up to 20 000px; server pre-measures heights at 9 widths so the first paint is already the right height; the last measured height is remembered per render, so a remount opens at it; the page itself has `scrollbar-width:none`. | Without a page pane: starts at 520px, grows to the page's height capped at 560px (and ≤70% of the window), then **scrolls inside**. With a page pane (the desktop chat): a 296px **clipped preview** with a fade and a footer; the whole page opens in the pane. Heights are remembered per message and version. | **4. Inner scrollbar / clipped preview**: a 900px table is cut at 296px or scrolls inside a 560px box. **5. Jump on load**: the frame opens at 520px and snaps to 180px for a short chart. |
| **How it is themed** | Page gets the app's own palette as CSS variables in the URL fragment before first paint; `host-context-changed` restyles a live page when the theme changes; `--background` = the thread canvas. | MCP Apps host context: the skin's resolved colours on `ui/initialize`, restyled live on `data-skin` change (MutationObserver), `--color-background-primary` = the **composer card** colour. | **6. Page background is the card colour, not the chat's**: a page that paints `--color-background-primary` shows a lighter/darker slab on the chat. Live skin change already works in OMB (kept). |
| **Where it sits in the reply** | Flat in the reply column, full reply width (728px desktop, ~360px phone), on the thread background; only a hover "open full screen" button. | In a card (`rounded-2xl bg-composer ring-1`), `max-w-[560px]` compact or `760px` with a header (title, origin, info, reload) and a toolbar (point, share, save, versions). | **7. A page looks like an attachment, not part of the answer**: a narrower box with chrome around it. |
| **Open large** | Hover button → full-screen dialog. | Footer "Open" → the page pane (desktop chat) or full screen over the window. | Same idea; OMB keeps its pane. |

What T3 has that we do **not** port: the 9-width server pre-measure (needs a headless browser on every publish: too
slow and too heavy for OMB's every page; we keep the remembered height and the page's own report instead), image
inlining of local paths (OMB already embeds folder files through `path`), the keyboard-shortcut forwarding (OMB's
frame host already owns keys), the mobile WebView (OMB phones show `fallback_text` and the card; see §4).

## 2. What this branch changes, per difference

| # | Change | Where | Switch |
|---|---|---|---|
| 1, 2 | `show_html` gains T3's layout and theme rules in OMB's variable names, in one sentence; the full guide comes back with a page check | `server/drivers/agents-catalog.ts` (profile swap), `server/drivers/agents-app-tools.ts` | `features.inlinePages` |
| 3 | `show_html` `check: true`: renders the page headless in OMB's own Chrome and answers with a PNG, the content height and the console; a console error or a looping height is refused with the reason; nothing is shown | `server/page-check.ts`, `server/drivers/agents-call-cards.ts` | same |
| 4, 5 | A page with `fit` sits at its content height (no inner scrollbar, cap 20 000px like T3), opens at its remembered height, and never jumps from 520px: before the page reports, the row reserves the last height it knew, else the bot's `height`, else the checked height | `src/components/app/AppMessage.tsx`, `AppFrame.tsx` (sizing only) | per row: `fit` |
| 6 | `--color-background-primary` maps to the chat background for a `fit` page | `src/components/app/app-host-context.ts` | per row |
| 7 | No card, no header: the reply's width, a hover button to open it in the page pane | `AppMessage.tsx` | per row |

## 3. The six cells

| | Leans on | Leans into it | Potential (the could) |
|---|---|---|---|
| **In T3 Code** | Headless Chromium download (shared with remote browser tabs); the attachment store; the MCP session per thread; the app theme palette (`themePalettes.ts`); `BrowserDocumentFrame` message bridge. | `html_preview` is the gate `html_render` points at; the image viewer (clicked images open in T3's viewer); file previews reuse the bootstrap's scroll script; mobile WebView reuses the theme. | Pre-measured heights could size other attachment previews; the check could run on any HTML file the bot writes. |
| **In OMB** | `show_html` → `createAppCard` (`server/chat-apps.ts`) → `AppPayload` (phone protocol) → `AppMessage`/`AppFrame` → MCP Apps bridge (`shared/app-frame/bridge.ts`) with the page helper reporting `size-changed`; OMB's own CDP Chrome (`server/browser/chrome/launch.ts`, `cdp/connection.ts`) for the check; the catalog profile env (`OMB_*`) for tool text. | Page pane (`PagePaneContext`), point mode, share/save/pin, versions, Save as app, rooms (view-only), published pages (`publishedBotHtml`), the data-dashboards skill. All keep working: `fit` only changes the row's chrome and height. | The check could back `publish_page` and Save as app ("does it render?"); the remembered heights could be saved on the row so a reload never jumps (needs a write per measure: listed, not built); the chart palette could feed `show_widget` charts so both look alike. |

Plug-ins wired: the check reuses OMB's Chrome resolver (no new dependency). Listed, not wired: the check before
`publish_page`; saving measured heights on the row.

## 4. Rows I touch

| Thing | Feeds it / reads it | Our other branches on it | Milind's 0.1.195 on it | Could break | Checked how |
|---|---|---|---|---|---|
| `show_html` tool text | catalog → every engine's tool list; goldens | `hars/inline-viz-genui` (show_widget text, not show_html), `hars/delegation-rules` (chart rule in the prompt) | unchanged since `fa94fa1f8` | budget; wording disagreeing with show_widget | goldens + budget test, switch off = byte-identical list |
| `AppPayload.fit` | server writes; desktop, web, phone read | none | `border`, `height` beside it | older apps: field ignored, card shown (N-1 reads N) | test: old payload parser keeps the row; phone protocol type is additive |
| `AppMessage.tsx` | every app row | `inline-viz-genui` adds `held` (placeholder until the reply streamed) on the frame line | `fa94fa1f8` compact card | conflict on the `current ? <AppFrame` line | `git merge-tree` against `origin/hars/inline-viz-genui` before every push |
| `AppFrame.tsx` | AppMessage, PageFullScreen, Local apps | `inline-viz-genui` must not need it | — | cap change for non-fit pages | fit-only prop, existing tests |
| `app-host-context.ts` | every frame's theme | none | — | MCP apps' colours | fit-only override; MCP apps never get `fit` |
| `features.inlinePages` | config.json → tool profile env → catalog | `inline-viz-genui` adds `readyCards` beside `autoRecall` | — | config schema strictness | placed after `claudeUserSkills`, away from the end where other branches add |
| `server/page-check.ts` (new) | `show_html check` | none | the bots' browser engine | a Chrome left running; ports | own temp profile, pipe transport, killed in `finally`; no port opened |

## 5. Cross-check with every feature in `asks.json`

| Feature | Contact | What I did |
|---|---|---|
| inline-viz-genui | Same row component and frame. It holds a page's scripts until the reply has streamed (`held`), and owns `show_widget`. | Edits in `AppMessage.tsx` kept off its lines; `AppFrame.tsx` only sizing. The rule which answers is in §6. Pair to check combined: a `fit` page that is `held`: placeholder at remembered height, then the page, one size change. |
| delegation-rules | Its chart rule tells bots to answer a trend with `show_widget`. | `show_html` text (switch on) points a plain chart of numbers at `show_widget`, so the rule still names one tool. |
| speed (perf-smooth, perf-plus) | A frame in a streaming reply. | Frame mounts once per document; height set only on `size-changed`, which the helper sends only when the height changes. Redraw count in PROOF.md. |
| documents-pane (doc-viewers, artifacts-pane) | "Open large". | Uses the page pane that exists (`PagePaneContext`); no new pane. |
| handoff-control, cross-machine, update-all, browser-tools, skill-usage-curator, skill-review-tools, safety-gates, automation-map, composio-parity, image-gen-chatgpt, signin-hermes, doc-comments | none found | — |
| browser-tools | Shares the Chrome binary the check launches. | The check uses its own temp profile, never a bot's profile or session. |

Saved transcripts and the previous release: `fit` is an optional field on `AppPayload`; 0.1.195 ignores it and draws
its card, so a thread written with the switch on still reads in 0.1.195.

## 6. Which one answers (one line, the same in every tool text)

> Numbers as a chart: `show_widget`. A lookup: a markdown table. A diagram, mockup, custom chart or anything those
> cannot draw: `show_html`.

## 7. How a person reaches it, and the owner's layout (`hars/ui-ux`, UI-MAP.md)

How a person reaches it: no Settings row is added (the switch is `features.inlinePages`
in `config.json`, off by default, after `claudeUserSkills`); with it on, a bot's page appears in the reply in the
conversation itself, and its hover "Open" button opens it large in the page pane that already exists (full screen where
there is no pane). Nothing is added to the chat header, Activity or Threads, and no new pane.

Fit with the owner's layout: the page takes the reply column's width, so beside his 370px bot panel it narrows with
the column rather than overflowing; the 390 screenshots stand in for the narrowest column. `git merge-tree --write-tree
HEAD hars/ui-ux` conflicts only in `src/locales/source-hashes.json`, and `hars/ui-ux` conflicts there with
`base-20261205` too: this branch changes no locale file.

Height on first paint: the bot passes the checked height as `height`, which `APP_LIMITS` caps at 720, so a checked
page taller than 720 opens at 720 and grows once to its full height; a page remembers its last height after that.
