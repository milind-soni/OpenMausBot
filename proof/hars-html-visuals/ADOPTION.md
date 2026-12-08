# ADOPTION: pages in the reply (hars/html-visuals)

## How a bot learns it

With `features.inlinePages` on, the bot's `show_html` description changes in one place. The four-variable "Theme:"
sentence becomes T3's layout and theme guide in OMB's variable names, in one sentence:

> It sits in your reply at its width (about 360px on phones) on the chat's background, as tall as its content: no
> background, card, border, title heading or side padding on html, body or the outer box; a box that needs a background
> takes --color-background-secondary, 16px padding and --border-radius-md; charts get fixed pixel heights; never vh units
> or height:100% on html or body (refused: they loop). Colours only from variables: […]. A plain chart of numbers is
> show_widget's Chart, a lookup a markdown table. check: true draws it unshown and returns a picture, its height and
> console errors (width 390 for a phone); show it once it passes, with that height. The page is the answer: after it, do not repeat its content as a table or list; one sentence at most.

The longer guide comes back only when the bot calls `show_html` with `check: true`, so it costs nothing until a page is
being made. The task suggested `server/app-docs.ts` for this guide, but that file is the page-document store, not
on-demand help (see VOCAB.md).

Every other tool's text is byte-for-byte the same, and with the switch off the whole tool list is byte-identical to
0.1.195 (goldens unchanged).

## What it costs in the tool list

| | Bytes | vs `BUDGET_BASELINE` (64 029) |
|---|---|---|
| Switch off | +0 | 0% |
| Switch on, whole default list | 54 329 → 55 179, **+850** | **+1.33%** (inside ±2%) |
| `show_html` alone | 2 455 → 3 305 | |

Measured by `server/drivers/agents-catalog-inline-pages.test.ts`, which holds the added bytes between 0 and 1 000.

## Option on `show_html` vs a new tool

| | Bytes in every turn's list | What the bot has to learn |
|---|---|---|
| **`check` and `width` on `show_html`** (built) | ≈260: two schema properties ≈50 plus one sentence ≈210 | one tool, one extra flag; the check answer tells it to call the same tool again with the same page |
| A T3-style `html_preview` tool (not built) | ≈600: name, a ≈250-character description, 4 described parameters, the wrapper | two tools that must agree; the layout guide is still needed on `show_html` |

The option is less than half the size, and a bot can't preview one page and show a different one.

## Will a real model use it? (eval)

`evals/inline-pages/cases.json` has 12 cases. Six should become a page: funnel-diagram, pricing-mockup, org-chart,
release-timeline, heatmap, styled-table-with-note. Six should not: plain-trend (show_widget Chart), lookup (markdown
table), one-number (words), a-picture, a-file, pick-a-time (show_widget). A page case passes if the turn checked the page
(`show_html` with `check: true`) and showed it; whether the row has `fit` is printed beside it. A near miss passes if
no page was made.

```
OMB_EVAL_LIVE=1 OMB_EVAL_LIVE_INSTANCE='{"instanceId":"claude","driver":"claudeAgent","model":"claude-sonnet-5","config":{"cli":"/path/to/claude"},"environmentFrom":["HOME","USER"]}' \
  node --experimental-strip-types evals/inline-pages/run-inline-pages.ts          # switch on
  … run-inline-pages.ts --off                                                      # same cases, switch off
```

Each case is a real model turn on the owner's account, so I did not run it. It is for the orchestrator (see PROOF.md).

## Which one answers (the rule, the same in every tool text)

> Numbers as a chart: `show_widget`. A lookup: a markdown table. A diagram, mockup, custom chart or anything those
> cannot draw: `show_html`.

- `show_html` (switch on) says it: "A plain chart of numbers is show_widget's Chart, a lookup a markdown table."
- `hars/delegation-rules`: its chart rule names `show_widget` for a trend; `show_html` now points a plain chart there
  too, so the rule still names one tool.
- **Needs the orchestrator:** `show_widget`'s own text at 0.1.195 still says "Data and results go in a markdown table in
  your message instead", which says nothing of charts. That text belongs to `hars/inline-viz-genui`
  (`agents-widget-tools.ts`), so I did not edit it. That branch should add the same line.

## Turning it on

`config.json` → `"features": { "inlinePages": true }` (off unless exactly `true`). No Settings row is added. The
owner's UI-MAP.md asks for nothing new in the header or panes, and the switch is for trying the feature, not a choice
for everyone yet.
