// The agents catalog's home-screen widget tools: each is a thin call to its internal route, which checks the tree, the
// bot and its limits.
import { HOME_WIDGET_LIMITS } from "../../shared/home-widget.ts";

import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

const PATHS: Readonly<Record<string, string>> = { pin_widget: "pin", unpin_widget: "unpin" };
export const HOME_WIDGET_TOOL_NAMES: ReadonlySet<string> = new Set(Object.keys(PATHS));

export async function callHomeWidgetTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse(`/api/internal/home-widgets/${PATHS[name]}`, { method: "POST", body: JSON.stringify(args) });
  return ok ? { text: String(body.text ?? "Done.") } : { text: String(body.error ?? "Could not change that widget. Try again shortly."), isError: true };
}

export const HOME_WIDGET_TOOL_DEFINITIONS = [
  {
    name: "pin_widget",
    description:
      "Make a home-screen widget for the person's phone whenever they ask for one, \"pin it to my phone\" included (their next meeting with a Join button, a to-do list). Needs no phone connected; not phone control. `widget` is a show_widget tree of only Card, ListView, ListViewItem, Box, Row, Col, Spacer, Divider, Text, Title, Caption, Label, Badge, Progress, Icon and Button: no inputs, images, charts or tables, and every action open_url or open_thread. Badge.color: success (green), danger (red), warning, info, discovery or secondary. Box.background: surface, secondary, tertiary or elevated. No CSS colors. small is 2 to 4 short lines, medium a Row of two Cols, large a short list. To keep it fresh, set a trigger that gathers the data and calls pin_widget again with its widget_id.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", maxLength: HOME_WIDGET_LIMITS.title, description: "Its name in the home-screen picker." },
        size: { type: "string", enum: ["small", "medium", "large"] },
        widget: { type: "object", additionalProperties: true },
        widget_id: { type: "string", description: "Only to replace a widget you pinned." },
      },
      required: ["title", "size", "widget"],
    },
  },
  {
    name: "unpin_widget",
    description: "Remove a widget you pinned from the home screen.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { widget_id: { type: "string" } },
      required: ["widget_id"],
    },
  },
];
