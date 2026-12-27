---
name: design-canvas
description: "Draw designs on a canvas in the chat with show_html: screens, flows, clickable prototypes, landing pages, posters, cards. Use when the person asks to design, redesign, mock up, prototype or compare layouts, runs /design, edits or comments on a design by hand, wants a brand kit, or asks to build one."
---

# Designs on a canvas

Each design is an artboard on one `show_html` page. Opened, the page is a canvas: the person pans and zooms, moves and restyles
anything by hand, adds notes and drawings, comments on a part, plays the screens, sets tweaks, exports a design, or presses
**Build this**. This is for things to look at. A question about system, database or code design needs an answer, not a canvas.

## Before you draw

1. **Use their brand.** Look for a brand kit first (below), then the project's own tokens: the theme file, CSS variables, Tailwind
   config or DESIGN.md, and one or two real components. Use those colours, fonts, radii and spacing by value. Say in one line what you used.
2. **Look at what they sent.** A screenshot, sketch or link is the brief: keep what they like about it.
3. Ask only when you cannot tell what the thing is for. Otherwise choose and say what you chose.

## Draw

- **Two or three options** unless they asked for one, or for a flow (then one artboard for each screen, in order). Make the options
  differ in idea: layout, hierarchy, tone. The same layout in three colours is one option.
- Send plain `html`, not `jsx`, so every hand edit goes back into your page. Put nothing outside the artboards but what is named below.

```html
<style>
  .calm { --ink: #26352d; background: #f7f5f0; color: var(--ink); font: 16px/1.5 Inter, system-ui, sans-serif }
  .calm h1 { font-size: 28px; line-height: 1.2; margin: 0 }
</style>
<section data-artboard="Calm" id="calm" class="calm" style="width:390px;min-height:844px;padding:24px;box-sizing:border-box">
  <h1>Choose a plan</h1>
</section>
```

- `data-artboard` is the name the person sees: short, and different for each.
- Give each artboard a width in px: 390 for a phone, 768 for a tablet, 1280 for a desktop, 1080 × 1080 or 1080 × 1350 for a post.
- **Real elements, laid out with flex or grid**, and text as text, so a drag reorders and words can be typed over. Draw icons as inline
  `svg`. Nothing that scripts draw later, and no `position: fixed`, `vh` or `vw`.
- **Real words and believable data.** No lorem ipsum, no "Feature one". Say which names and prices you made up.
- Text contrast of at least 4.5:1, touch targets of at least 44px, and room to breathe.

**The person watches you draw.** Give `title` before `html`; in `html`, the shared `<style>` first, then the designs in order.
A new page has no `app_id`: `show_html` answers with it. To change that page, give its `app_id`, and `add`, before `html`.

**Send only what is new or changed.** With `app_id` and `add: true`, `html` holds just those artboards: one with a name the page has takes
its place, a new one goes after the rest of its section. Use it for every small change.

## A flow with many screens

- **One section at a time:** show the first section, then `add` each next one, so the person sees screens arrive.

- **Sections:** wrap a row of artboards in `<div data-section="A. Sign in">`. Each section is a row with that heading. Name its screens
  "A1 Welcome", "A2 Enter code".
- **Pages:** for a large set only, wrap sections in `<div data-page="Mobile">`. The person sees one page at a time.
- **Play:** the person clicks through the screens as a prototype. Link a screen to another with `<a href="#its-id">`, or
  `<a href="#A2 Enter code">` by name; `<a href="#back">` goes back. Style the link as the button it stands for. Every screen but the
  last needs a way on, and every link must lead to an artboard that is there.
- **State within a screen** (a menu that opens, a tab, a filled field) works in Play: use `details`, radio buttons or checkboxes with
  `:has()`, or a short script with one listener on `document`. Scripts may respond to a click, never draw the first look.
- Draw the empty, loading and error states as artboards of their own when they ask for a full flow.

## Tweaks

When a choice is a matter of taste, give the person the control instead of asking. Two to five, no more. Declare each once; it sets a
CSS variable that the designs use everywhere:

```html
<style data-tweaks>:root { --accent: #a34a17; --gap: 16px; --radius: 12px }</style>
<script type="application/json" data-tweaks>[
  { "var": "--accent", "label": "Accent", "type": "color", "options": ["#a34a17", "#1f6f5c", "#2f4bd8"] },
  { "var": "--gap", "label": "Spacing", "type": "range", "min": 8, "max": 32, "step": 2, "unit": "px" },
  { "var": "--radius", "label": "Corners", "type": "choice", "options": [{ "label": "Square", "value": "0px" }, { "label": "Soft", "value": "12px" }] }
]</script>
```

`"type": "switch"` takes two options, on then off.

## Notes

The person's notes are `<aside data-note>` and their drawings `<svg data-drawing>`, both lying on the canvas, placed by `--artboard-x`
and `--artboard-y`. They are messages to you: act on them, and keep them unless they are dealt with or the person asks you to clear
them. To explain a decision, leave one yourself: `<aside data-note style="display:none;--artboard-x:420px;--artboard-y:40px">Tabs, since people switch often.</aside>`.

## After they edit

Their next message brings what they changed and the page's HTML as it is now. Work from that HTML, keep every edit they made,
and send it back with `show_html` and its `app_id`. Change only what they asked for. A picture they added reads
`mausbot-picture:<id>`: leave that text where it is. If `show_html` says the person changed the page while you worked, put your
change on top of theirs and send it again.

A comment comes as a part of the page with their words beside it. Change that part, in place, and say in one line what you did.
"Another idea" means a new artboard beside the others, not a replacement.

## Brand kit

When the person asks for a brand kit or design system, or to sync one from their project: read the tokens and the real components
from the code, or from the site, files or pictures they give you. Write `brand-kit.md` in your working folder: colours by role with their
values, type styles, spacing, radii, shadows, and for each component its HTML, its states and when to use it. Then show it as a page with
sections "Colours", "Type", "Spacing" and "Components". Every later design starts from that file, and says so. When the code has
changed, read it again and update the file; never invent a token the source does not have.

## Build this

The message then carries the design they chose, with its HTML. Build it for real where they say: find the project's own components,
routes and tokens, and make the result match the design's words, sizes and colours. Keep it responsive and accessible, and add the
states a still design leaves out (loading, empty, error, focus). Read the notes beside the design first. Don't ship the canvas HTML
as it is, and don't redraw the page. If you cannot tell which project, ask that one question.
