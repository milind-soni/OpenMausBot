// Security: in the tool routes the bot and its thread are the internal capability's, never a body field, and a bot
// replaces or unpins only its own widgets. A viewer lists only widgets of chats they read, and removes one only of a bot
// they may edit.
import { z } from "zod";

import { HOME_WIDGET_ID, HOME_WIDGET_LIMITS, HOME_WIDGET_SIZES, parseHomeWidgetInput, type HomeWidget, type HomeWidgetList } from "../../shared/home-widget.ts";
import type { WidgetRoot } from "../../shared/widget.ts";
import { homeWidgetVisible, type VisibleSet } from "../bot-visibility.ts";
import { redactNode } from "../chat-widgets.ts";
import type { HomeWidgetStore } from "../home-widgets/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const TOOL_PATH = "/api/internal/home-widgets";
const HOW_TO_ADD = (title: string) =>
  `To add it: on iPhone, touch and hold the home screen, tap Edit, then Add Widget, and choose MausBot "Pinned widget"; then touch and hold that widget, tap Edit Widget and pick "${title}". On Android, add the MausBot "Pinned widget": it shows the newest pinned widget. On a Mac with the desktop app, right-click the desktop, choose Edit Widgets and add the OpenMausBot "Pinned widget"; right-click it and choose Edit Widget to pick "${title}".`;

const pinSchema = z.object({
  widget_id: z.string().regex(HOME_WIDGET_ID).optional(),
  title: z.string().trim().min(1).max(HOME_WIDGET_LIMITS.title),
  size: z.enum(["small", "medium", "large"]),
  widget: z.unknown(),
}).strict();
const unpinSchema = z.object({ widget_id: z.string() }).strict();

export interface HomeWidgetToolDeps {
  widgets: Pick<HomeWidgetStore, "get" | "pin" | "remove">;
  requireActive(): void;
  botId(): string;
  threadId(): string;
  readBody(): Promise<unknown>;
  /** Why this turn may not put something on the person's home screen, else null. */
  refusal(): string | null;
  /** Posts the tree in the chat as the server's own card, so the person sees what was pinned. */
  preview(root: WidgetRoot): { ok: true } | { ok: false; error: string };
  changed(widget: HomeWidget): void;
  deleted(id: string): void;
}

export function createHomeWidgetToolRoutes(deps: HomeWidgetToolDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path !== `${TOOL_PATH}/pin` && path !== `${TOOL_PATH}/unpin`) return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const raw = await deps.readBody();
    deps.requireActive();
    const refused = deps.refusal();
    if (refused) return json(res, 403, { error: refused });
    const botId = deps.botId();
    if (path === `${TOOL_PATH}/unpin`) {
      const parsed = unpinSchema.safeParse(raw);
      const widget = parsed.success ? deps.widgets.get(parsed.data.widget_id) : null;
      if (!widget || widget.botId !== botId) return json(res, 404, { error: "No widget of yours is pinned with that widget_id." });
      deps.widgets.remove(widget.id);
      deps.deleted(widget.id);
      return json(res, 200, { text: `Unpinned widget ${widget.id}.` });
    }
    const parsed = pinSchema.safeParse(raw);
    if (!parsed.success) {
      return json(res, 400, { error: `pin_widget takes title (1 to ${HOME_WIDGET_LIMITS.title} characters), size (${HOME_WIDGET_SIZES.join(", ")}), widget, and widget_id only to replace a widget you pinned.` });
    }
    const tree = parseHomeWidgetInput(parsed.data.widget);
    if (!tree.ok) return json(res, 400, { error: tree.error });
    const { widget_id: id, title, size } = parsed.data;
    const root = redactNode(tree.value) as WidgetRoot;
    const pinned = deps.widgets.pin({ ...(id ? { id } : {}), botId, threadId: deps.threadId(), title, size, root });
    if (!pinned.ok) return json(res, pinned.status, { error: pinned.error });
    const { widget } = pinned;
    if (pinned.created) {
      const shown = deps.preview(root);
      if (!shown.ok) {
        deps.widgets.remove(widget.id);
        return json(res, 400, { error: shown.error });
      }
    }
    deps.changed(widget);
    return json(res, pinned.created ? 201 : 200, {
      text: pinned.created
        ? `Pinned as widget ${widget.id}; a preview is in this chat. ${HOW_TO_ADD(title)} To keep it fresh, set a trigger that gathers the data and calls pin_widget with widget_id "${widget.id}".`
        : `Updated pinned widget ${widget.id}.`,
    });
  };
}

export interface HomeWidgetRouteDeps {
  widgets: Pick<HomeWidgetStore, "list" | "get" | "remove">;
  /** The same filter the GET /api/bots listing applies to this caller. */
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "bot" | "thread" | "level">;
  deleted(id: string): void;
}

export function createHomeWidgetRoutes(deps: HomeWidgetRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path === "/api/home-widgets") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const visible = deps.visibleFor(auth);
      const list: HomeWidgetList = { widgets: deps.widgets.list().filter((widget) => homeWidgetVisible(widget, visible)) };
      return json(res, 200, list);
    }
    const match = /^\/api\/home-widgets\/([^/]+)$/.exec(path);
    if (!match) return PASS;
    if (method !== "DELETE") return json(res, 405, { error: "method not allowed" });
    const visible = deps.visibleFor(auth);
    const widget = deps.widgets.get(match[1]!);
    // A widget of a chat this viewer can't read answers as a missing one, so ids can't probe what others pinned.
    if (!widget || !homeWidgetVisible(widget, visible)) return json(res, 404, { error: "That widget is no longer pinned." });
    if (visible.level(widget.botId) !== "edit") return json(res, 403, { error: "Only someone who can edit this bot can remove its widgets." });
    deps.widgets.remove(widget.id);
    deps.deleted(widget.id);
    return json(res, 200, { ok: true });
  };
}
