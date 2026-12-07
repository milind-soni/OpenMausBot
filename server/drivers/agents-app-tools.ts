export const APP_TOOL_DEFINITIONS = [
  {
    name: "show_html",
    description:
      "Use for a diagram, or a small tool, game or tracker to make: it runs here, not as a zip unless a file is asked for. Shows a small self-contained web page in this chat, where the person can point at a part to change: a diagram, a mini app, a game, a calculator, a report. Charts, forms and choices go in show_widget. Send `html` (a document or a fragment, with inline style and script), `jsx`, one React component file with a default export (it can import react, lucide-react icons, echarts, and Chart and useTheme from \"mausbot\", and style with Tailwind classes), or `path`, a folder in your working folder with index.html and its files (up to 5 MB). It runs in a locked sandbox: no network requests, storage, popups or form posts; scripts, styles and fonts load only from cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com and Google Fonts, images only as data: URLs or from those; embed the data. Theme: --color-text-primary, --color-background-primary, --color-border-primary, --font-sans. In the page, mausbot.send(text) puts text in their message box after they click in it, mausbot.open(url) opens a link, mausbot.setContext(text) tells you what they see. uses [\"data\"]: mausbot.data.query(sql) SELECTs your Data tables; \"state\": await mausbot.state.get(key) and set(key, value) keep its data, as localStorage throws here; a room's page gets no uses. At most 256 KB. Call again with its app_id to replace it; it reloads. Never put secrets in it. In rooms everyone sees it, view-only. For a data dashboard, follow the data-dashboards skill. Asked for a claude.ai Artifact? Those need Claude's own claude.ai sign-in and are not available to bots here: say so in one line, then make it with this tool, or publish_page for a public link.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        html: { type: "string" },
        jsx: { type: "string" },
        path: { type: "string", description: "A folder with index.html, or an .html file." },
        title: { type: "string", description: "One line, at most 80 characters; a new page needs one." },
        height: { type: "number", description: "Starting pixels, 80 to 720; give it for maps, canvases, games or a full window." },
        fallback_text: { type: "string", description: "Optional plain text for clients without pages." },
        frameless: { type: "boolean", description: "true drops the card frame; a replacement keeps its frame unless given." },
        live: { type: "boolean", description: "With path: true reloads it when its folder changes." },
        uses: { type: "array", items: { type: "string" } },
        app_id: { type: "string", description: "Only to replace a page you showed." },
      },
    },
  },
];

/** show_html as a bot sees it with features.inlinePages on (the default): the page sits in the reply, so its words are the
 * reply's layout rules in place of the card's, in no more bytes than the card's show_html (T3 Code's guide for its
 * inline renders, MIT, packages/shared/src/htmlRender.ts at aadf2c57, in the MCP Apps variable names OMB's pages get).
 * It drops what a page in the reply has no use for (a card frame) and adds the check. */
export const INLINE_SHOW_HTML_DESCRIPTION =
  "Use for a comparison card, dashboard, diagram or custom visual, or a small tool, game or tracker to make: it runs here (no zip unless a file is asked for). In your reply; the person can point at a part to change. A plain chart or a choice is show_widget; rows to look up are a table in your text. Send `html` (inline style and script), `jsx`, one React component (default export; imports react, lucide-react, echarts, and Chart and useTheme from \"mausbot\"; Tailwind classes), or `path`, a folder in your working folder with index.html (up to 5 MB). Sandboxed: no network, storage, popups or forms; scripts, styles and fonts only from cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com, Google Fonts; images data: or from those; embed the data. It sits at the reply's width (about 360px on phones) on the chat's ground, as tall as its content: no background, card, border, title or side padding; boxes --color-background-secondary, --border-radius-md; charts fixed px heights; no vh or height:100% on html or body. Colours: --color-text-primary, -secondary, --color-border-primary, series --color-text-info, -success, -warning, -danger; --font-sans. check: true returns its picture, height and console errors, unshown (width 390: a phone); then show it by check_id. mausbot.send(text) fills their message box after a click in the page, mausbot.open(url) opens a link, mausbot.setContext(text) tells you what they see. uses [\"data\"]: mausbot.data.query(sql) SELECTs your Data tables; \"state\": await mausbot.state.get(key) and set(key, value) keep its data (no localStorage); none in rooms. At most 256 KB. app_id replaces it. No secrets. Rooms see it view-only. Data dashboards: the data-dashboards skill. No claude.ai Artifacts here: say so in a line, then use this, or publish_page for a public link. After it, one sentence at most; never repeat its content.";

/** What a check adds to show_html's input. */
const CHECK_PROPERTIES = { check: { type: "boolean" }, width: { type: "number" }, check_id: { type: "string" } } as const;

/** Sent back with a check that did not pass only: what the description has no room for. */
export const INLINE_PAGE_CHECK_GUIDE =
  "Also: fluid widths; axis labels --color-text-secondary, grid lines --color-border-tertiary; tables and notes 13px to 14px.";

export function inlinePageTool<T extends { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }>(tool: T): T {
  if (tool.name !== "show_html") return tool;
  const { frameless: _frameless, height: _height, ...kept } = tool.inputSchema.properties;
  return {
    ...tool,
    description: INLINE_SHOW_HTML_DESCRIPTION,
    // height stays as a hint for the unseen frame; the page's own content sets how tall it is.
    inputSchema: { ...tool.inputSchema, properties: { ...kept, height: { type: "number" }, ...CHECK_PROPERTIES } },
  };
}

/** Every show_html call is held to this: the card's input and the check's, whichever list the bot was shown. */
export const SHOW_HTML_FULL_SCHEMA = {
  ...APP_TOOL_DEFINITIONS[0]!.inputSchema,
  properties: { ...APP_TOOL_DEFINITIONS[0]!.inputSchema.properties, ...CHECK_PROPERTIES },
};
