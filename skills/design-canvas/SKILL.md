---
name: design-canvas
description: "Draw designs on a canvas in the chat with show_html: screens, flows, landing pages, posters, cards. Use when the person asks to design, redesign, mock up or compare layouts, runs /design, edits a design by hand, or asks to build one."
---

# Designs on a canvas

Each design is an artboard on one `show_html` page. Opened, the page is a canvas: the person pans and zooms, moves, resizes and
restyles anything by hand, points at a part to ask for a change, exports a design, or presses **Build this**. This is for things to
look at. A question about system, database or code design needs an answer, not a canvas.

## Before you draw

1. **Use their brand.** When a project is at hand, read its design tokens first: the theme file, CSS variables, Tailwind config or
   DESIGN.md, and one or two real components. Use those colours, fonts, radii and spacing by value. Say in one line what you used.
2. **Look at what they sent.** A screenshot, sketch or link is the brief: keep what they like about it.
3. Ask only when you cannot tell what the thing is for. Otherwise choose and say what you chose.

## Draw

- **Two or three options** unless they asked for one, or for a flow (then one artboard for each screen, in order). Make the options
  differ in idea: layout, hierarchy, tone. The same layout in three colours is one option.
- Send plain `html`, not `jsx`, so every hand edit goes back into your page. Put nothing outside the artboards.

```html
<style>
  .calm { --ink: #26352d; background: #f7f5f0; color: var(--ink); font: 16px/1.5 Inter, system-ui, sans-serif }
  .calm h1 { font-size: 28px; line-height: 1.2; margin: 0 }
</style>
<section data-artboard="Calm" class="calm" style="width:390px;min-height:844px;padding:24px;box-sizing:border-box">
  <h1>Choose a plan</h1>
</section>
```

- `data-artboard` is the name the person sees: short, and different for each.
- Give each artboard a width in px: 390 for a phone, 768 for a tablet, 1280 for a desktop, 1080 × 1080 or 1080 × 1350 for a post.
- **Real elements, laid out with flex or grid**, and text as text, so a drag reorders and words can be typed over. Draw icons as inline
  `svg`. Nothing that scripts draw later, and no `position: fixed`, `vh` or `vw`.
- **Real words and believable data.** No lorem ipsum, no "Feature one". Say which names and prices you made up.
- Text contrast of at least 4.5:1, touch targets of at least 44px, and room to breathe.

## After they edit

Their next message brings what they changed and the page's HTML as it is now. Work from that HTML, keep every edit they made,
and send the whole page back with `show_html` and its `app_id`. Change only what they asked for. A picture they added reads
`mausbot-picture:<id>`: leave that text where it is.

"Another idea" means a new artboard beside the others, not a replacement.

## Build this

The message then carries the design they chose, with its HTML. Build it for real where they say: find the project's own components,
routes and tokens, and make the result match the design's words, sizes and colours. Keep it responsive and accessible, and add the
states a still design leaves out (loading, empty, error, focus). Don't ship the canvas HTML as it is, and don't redraw the page.
If you cannot tell which project, ask that one question.
