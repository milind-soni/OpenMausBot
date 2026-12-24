// The Mac's own "Pinned widget" (native/widgets): the widgets bots pinned (the server's home-widgets.json) as a draw
// list the widget extension reads from the app's App Group. The extension cannot reach the server, so the app hands
// the list to the bundled widget-sync helper each time the file changes.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import path from "node:path";

const STORE_FILE = "home-widgets.json";
const NODE_LIMIT = 60;
const MAX_DEPTH = 8;
const ID = /^[\w-]{1,128}$/;

/** ChatKit's icon names as SF Symbols; a name missing here draws a dot. */
const SF_SYMBOLS = {
  info: "info.circle", agent: "person.crop.circle", analytics: "chart.xyaxis.line", atom: "atom", batch: "square.stack.3d.up", bolt: "bolt.fill",
  "book-open": "book", "book-closed": "book.closed", "book-clock": "book.closed", bug: "ladybug", calendar: "calendar", chart: "chart.bar",
  check: "checkmark", "check-circle": "checkmark.circle", "check-circle-filled": "checkmark.circle.fill", "chevron-left": "chevron.left",
  "chevron-right": "chevron.right", "circle-question": "questionmark.circle", compass: "safari", confetti: "party.popper", cube: "cube",
  desktop: "desktopcomputer", document: "doc.text", dot: "circle.fill", "dots-horizontal": "ellipsis", "dots-vertical": "ellipsis",
  "empty-circle": "circle", "external-link": "arrow.up.right.square", globe: "globe", keys: "key", lab: "flask", images: "photo.on.rectangle",
  lifesaver: "lifepreserver", lightbulb: "lightbulb", mail: "envelope", "map-pin": "mappin", maps: "map", mobile: "iphone",
  name: "person.text.rectangle", notebook: "book.closed", "notebook-pencil": "square.and.pencil", "page-blank": "doc", phone: "phone",
  play: "play.fill", plus: "plus", profile: "person.crop.circle", "profile-card": "person.text.rectangle", reload: "arrow.clockwise", star: "star",
  "star-filled": "star.fill", search: "magnifyingglass", sparkle: "sparkle", "sparkle-double": "sparkles",
  "square-code": "chevron.left.forwardslash.chevron.right", "square-image": "photo", "square-text": "text.alignleft", suitcase: "suitcase",
  "settings-slider": "slider.horizontal.3", user: "person", wreath: "laurel.leading", write: "pencil", "write-alt": "square.and.pencil",
  "write-alt2": "pencil.line", "pull-request": "arrow.triangle.pull", upload: "square.and.arrow.up", download: "square.and.arrow.down",
  clock: "clock", lock: "lock", link: "link", file: "doc", folder: "folder", bell: "bell", warning: "exclamationmark.triangle", close: "xmark",
  "arrow-right": "arrow.right",
};

const INKS = ["primary", "secondary", "tertiary", "success", "warning", "danger"];
const TEXT_POINTS = { xs: 11, sm: 13, md: 14, lg: 17, xl: 20 };
const TITLE_POINTS = { sm: 15, md: 17, lg: 20, xl: 24, "2xl": 28, "3xl": 34, "4xl": 40, "5xl": 48 };
const CAPTION_POINTS = { sm: 11, md: 12, lg: 13 };
const ICON_POINTS = { xs: 12, sm: 14, md: 16, lg: 20, xl: 24, "2xl": 28, "3xl": 32 };
const BADGE_TONES = { secondary: "secondary", success: "success", danger: "danger", warning: "warning", info: "info", discovery: "info" };

const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const text = (node, key) => (typeof node[key] === "string" ? node[key] : "");
const oneOf = (node, key, allowed) => (allowed.includes(node[key]) ? node[key] : undefined);
const sized = (node, sizes) => (typeof node.size === "string" && Object.hasOwn(sizes, node.size) ? sizes[node.size] : undefined);

const chatLink = (threadId, botId) => `openmausbot://thread/${encodeURIComponent(threadId)}${botId ? `?bot=${encodeURIComponent(botId)}` : ""}`;

/** Where a press goes: an https address as written, or this app's chat link for `open_thread`; anything else opens nothing. */
function pressLink(action) {
  const payload = action?.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return "";
  if (action.type === "open_thread") {
    const { botId, groupId, threadId } = payload;
    if (typeof threadId !== "string" || !ID.test(threadId)) return "";
    if (typeof botId === "string" && ID.test(botId) && groupId === undefined) return chatLink(threadId, botId);
    // A group's chat has no bot to name; the page finds it by the thread alone.
    return typeof groupId === "string" && ID.test(groupId) && botId === undefined ? chatLink(threadId) : "";
  }
  const { url } = payload;
  return action.type === "open_url" && typeof url === "string" && url.length <= 2_048 && /^https:\/\/[^\s/?#]+[^\s]*$/i.test(url) ? url : "";
}

function textNode(node, sizes, fallbackSize, ink, fallbackWeight, lines) {
  const weight = oneOf(node, "weight", ["normal", "medium", "semibold", "bold"]);
  const maxLines = finite(node.maxLines);
  return {
    kind: "text",
    value: text(node, "value"),
    size: sized(node, sizes) ?? fallbackSize,
    weight: weight === undefined ? fallbackWeight : weight === "normal" ? "regular" : weight,
    ink: oneOf(node, "color", INKS) ?? ink,
    lines: node.truncate === true ? 1 : maxLines === undefined ? lines : clamp(Math.round(maxLines), 1, 6),
  };
}

function inset(node) {
  const side = (value) => clamp(finite(value) ?? 0, 0, 16);
  if (Array.isArray(node.padding) && node.padding.length === 4) return Math.max(...node.padding.map(side));
  return side(node.padding);
}

function stack(node, axis, link, depth, budget, gap = 8) {
  const align = oneOf(node, "align", ["start", "center", "end"]);
  const children = [];
  if (depth < MAX_DEPTH) {
    for (const child of Array.isArray(node.children) ? node.children : []) {
      const drawn = drawNode(child, depth + 1, budget);
      if (drawn) children.push(drawn);
    }
  }
  return {
    kind: "stack",
    axis,
    gap: clamp(finite(node.gap) ?? gap, 0, 24),
    padding: inset(node),
    align: align === "center" ? "center" : align === "end" ? "trailing" : axis === "horizontal" ? "center" : "leading",
    fill: oneOf(node, "background", ["surface", "secondary", "tertiary", "elevated"]) ?? "none",
    grow: (finite(node.flex) ?? 0) >= 0.005,
    link,
    children,
  };
}

/** One node of a bot's tree as the desktop draws it; undefined for what a widget cannot show. */
function drawNode(node, depth = 0, budget = { nodes: 0 }) {
  if (typeof node !== "object" || node === null || budget.nodes >= NODE_LIMIT) return undefined;
  budget.nodes += 1;
  switch (node.type) {
    case "Card":
    case "ListView":
    case "Col":
      return stack(node, "vertical", "", depth, budget);
    case "Row":
      return stack(node, "horizontal", "", depth, budget);
    case "Box":
      return stack(node, node.direction === "row" ? "horizontal" : "vertical", "", depth, budget);
    case "ListViewItem":
      return stack(node, "horizontal", pressLink(node.onClickAction), depth, budget, 10);
    case "Text":
    case "Label":
      return textNode(node, TEXT_POINTS, 14, "primary", "regular", 3);
    case "Title":
      return textNode(node, TITLE_POINTS, 17, "primary", "semibold", 2);
    case "Caption":
      return textNode(node, CAPTION_POINTS, 12, "tertiary", "regular", 2);
    case "Badge":
      return { kind: "badge", label: text(node, "label"), tone: (typeof node.color === "string" && Object.hasOwn(BADGE_TONES, node.color) ? BADGE_TONES[node.color] : undefined) ?? "secondary", solid: node.variant === "solid" };
    case "Button": {
      const style = oneOf(node, "style", ["primary", "secondary", "quiet", "danger"]) ?? "secondary";
      return { kind: "button", label: text(node, "label"), tone: style === "primary" ? "info" : style === "danger" ? "danger" : "secondary", solid: style === "primary" || style === "danger", link: pressLink(node.onClickAction) };
    }
    case "Progress":
      return { kind: "progress", value: clamp(finite(node.value) ?? 0, 0, 1), label: text(node, "label") };
    case "Icon": {
      const name = text(node, "name");
      return { kind: "icon", symbol: Object.hasOwn(SF_SYMBOLS, name) ? SF_SYMBOLS[name] : "circle.fill", size: sized(node, ICON_POINTS) ?? 16, ink: oneOf(node, "color", INKS) ?? "secondary" };
    }
    case "Spacer":
      return { kind: "spacer" };
    case "Divider":
      return { kind: "divider" };
    default:
      // A type this build does not know draws its children, as in the chat.
      return Array.isArray(node.children) && node.children.length > 0 ? stack(node, "vertical", "", depth, budget) : undefined;
  }
}

/** What the widget extension reads (native/widgets/Shared/Model.swift decodes exactly this): `widgets` newest first. */
export function macWidgetList(widgets, words) {
  const drawn = [];
  for (const widget of Array.isArray(widgets) ? widgets : []) {
    if (typeof widget?.id !== "string" || typeof widget.threadId !== "string" || typeof widget.botId !== "string") continue;
    const root = drawNode(widget.root);
    if (root) drawn.push({ id: widget.id, title: typeof widget.title === "string" ? widget.title : "", link: chatLink(widget.threadId, widget.botId), root });
  }
  return { version: 1, words, widgets: drawn };
}

/** The store's widgets; an empty list before the first pin, null for a file this build does not read. */
function storedWidgets(dataDir) {
  let stored;
  try {
    stored = JSON.parse(readFileSync(path.join(dataDir, STORE_FILE), "utf8"));
  } catch (error) {
    return error?.code === "ENOENT" ? [] : null;
  }
  return stored?.version === 1 && Array.isArray(stored.widgets) ? stored.widgets : null;
}

/**
 * Keeps the Mac widget showing what `dataDir` holds: `watch(dataDir)` sends the list once, then again whenever the
 * server rewrites its file. Without the helper (not a Mac, a development run, a build signed without a team) it does
 * nothing, and it never throws into its caller.
 */
export function createMacWidgets({ helper, t, log = () => {} }) {
  const usable = Boolean(helper) && existsSync(helper);
  let watcher = null, timer = null, sent = null;

  function sync(dataDir) {
    const widgets = storedWidgets(dataDir);
    if (!widgets) return;
    const list = JSON.stringify(macWidgetList(widgets, { empty: t("native.widgets.empty"), newest: t("native.widgets.newest") }));
    if (list === sent) return;
    const child = spawn(helper, [], { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    let said = "";
    child.stderr.on("data", (chunk) => { said = (said + chunk).slice(-500); });
    child.on("error", (error) => log(`widgets: ${error.message}`));
    child.on("exit", (code) => {
      if (code === 0) sent = list;
      else log(`widgets: widget-sync exited ${code} ${said.trim()}`);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(list);
  }

  return {
    watch(dataDir) {
      if (!usable) return;
      try {
        watcher?.close();
        sync(dataDir);
        // The directory, not the file: the server replaces the file by rename, which a watch on the file loses.
        watcher = watch(dataDir, (_event, name) => {
          if (name !== STORE_FILE) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            try { sync(dataDir); } catch (error) { log(`widgets: ${error?.message ?? error}`); }
          }, 300);
        });
        watcher.on("error", (error) => log(`widgets: ${error.message}`));
      } catch (error) {
        log(`widgets: ${error?.message ?? error}`);
      }
    },
    close() {
      clearTimeout(timer);
      watcher?.close();
      watcher = null;
    },
  };
}
