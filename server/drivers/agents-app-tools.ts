export const APP_TOOL_DEFINITIONS = [
  {
    name: "show_html",
    description:
      "Use for a comparison card, dashboard, diagram or custom visual, or a small tool, game or tracker to make: it runs here, not as a zip unless a file is asked for. Shows a small self-contained web page in this chat, where the person can point at a part to change. Plain charts, forms and choices go in show_widget. Send `html` (a document or a fragment, with inline style and script), `jsx`, one React component file with a default export (it can import react, lucide-react icons, echarts, and Chart and useTheme from \"mausbot\", and style with Tailwind classes), or `path`, a folder in your working folder with index.html and its files (up to 5 MB). It runs in a locked sandbox: no network requests, storage, popups or form posts; scripts, styles and fonts load only from cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com and Google Fonts, images only as data: URLs or from those; embed the data. Theme: --color-text-primary, --color-background-primary, --color-border-primary, --font-sans. In the page, mausbot.send(text) puts text in their message box after they click in it, mausbot.open(url) opens a link, mausbot.setContext(text) tells you what they see. uses [\"data\"]: mausbot.data.query(sql) SELECTs your Data tables; \"state\": await mausbot.state.get(key) and set(key, value) keep its data, as localStorage throws here; a room's page gets no uses. At most 256 KB. Call again with its app_id to replace it; it reloads. Never put secrets in it. In rooms everyone sees it, view-only. For a data dashboard, follow the data-dashboards skill. Asked for a claude.ai Artifact? Those need Claude's own claude.ai sign-in and are not available to bots here: say so in one line, then make it with this tool, or publish_page for a public link.",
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

type AppTool = (typeof APP_TOOL_DEFINITIONS)[number];

const CARD_THEME = "Theme: --color-text-primary, --color-background-primary, --color-border-primary, --font-sans.";

/** T3 Code's layout and theme guide for its inline renders (MIT, packages/shared/src/htmlRender.ts at aadf2c57), in the
 * MCP Apps variable names OMB's pages get. */
export const INLINE_PAGE_GUIDE =
  "It sits in your reply at its width (about 360px on phones) on the chat's background, as tall as its content: no background, card, border, title heading or side padding on html, body or the outer box; a box that needs a background takes --color-background-secondary, 16px padding and --border-radius-md; charts get fixed pixel heights; never vh units or height:100% on html or body (refused: they loop). Colours only from variables: --color-text-primary and -secondary, --color-border-primary, series in --color-text-info, -success, -warning, -danger; --font-sans. A plain chart of numbers is show_widget's Chart, a lookup a markdown table. check: true draws it unshown and returns a picture, its height and console errors (width 390 for a phone); once it passes, show it with the check_id it returns instead of the page. The page is the answer: after it, do not repeat its content as a table or list; one sentence at most.";

/** The longer guide, sent back with a check only. */
export const INLINE_PAGE_CHECK_GUIDE =
  "Layout: html and body keep no background, margin-free outer box, no outer card, border, banner title or side padding; this wins over any rule that sets a page background. Use fluid widths. A box that needs its own background: --color-background-secondary, 16px padding, var(--border-radius-md) corners. Charts: fixed pixel heights, series colours --color-text-info, --color-text-success, --color-text-warning, --color-text-danger, axis and labels --color-text-secondary, grid lines --color-border-tertiary. Text: --color-text-primary, --font-sans; tables and notes 13px to 14px. Let content set the height: never vh units or height:100% on html or body.";

/** show_html as a bot sees it with features.inlinePages on: the guide in place of the card's theme line, and check. */
export function inlinePageTool<T extends { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }>(tool: T): T {
  if (tool.name !== "show_html") return tool;
  return {
    ...tool,
    description: tool.description.replace(CARD_THEME, INLINE_PAGE_GUIDE),
    inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, check: { type: "boolean" }, width: { type: "number" }, check_id: { type: "string", description: "A page that passed check: true, shown without sending it again." } } },
  };
}

export const INLINE_SHOW_HTML: AppTool = inlinePageTool(APP_TOOL_DEFINITIONS[0]!);
