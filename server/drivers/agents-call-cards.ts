// The agents tools that put something in front of the person: the Watcher's options card, the widget tools and the
// page tools.
import { randomUUID } from "node:crypto";

import { agentsCallMember } from "../../shared/agents-tool-names.ts";
import { appUsesList, parseShowHtmlInput, parseUpdateHtmlInput } from "../../shared/app.ts";
import { parseOptionsCardInput, WATCHER_OPTIONS_CARD_BOT_ID } from "../../shared/options-card.ts";
import { parseWidgetInput, widgetAdvice } from "../../shared/widget.ts";

import type { PageCheck } from "../page-check.ts";
import { INLINE_PAGE_CHECK_GUIDE } from "./agents-app-tools.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const CARD_TOOL_NAMES: ReadonlySet<string> = new Set(["create_options_card", "show_widget", "show_draft", "show_html"]);

const CARD_ROUTE = "/api/internal/options-card";

const MASKED = " Something in it read as a secret and was masked before it was stored. Never put secrets in a page or a widget.";

/** Pages that passed a check, so showing one does not send it again, for this run only. Security: conversations can share
 * this process, so a page is handed back only to the bot and conversation it was checked for. */
const CHECKED = new Map<string, { owner: string; call: Json; at: number }>();
const CHECKED_KEEP = { pages: 20, ms: 30 * 60_000 } as const;
const PAGE_FIELDS = ["html", "jsx", "path"] as const;

const ownerOf = (context: ToolCallContext) => JSON.stringify([context.botId, context.threadId]);

function rememberChecked(call: Json, context: ToolCallContext): string {
  const id = `chk_${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  for (const [key, kept] of CHECKED) if (now - kept.at > CHECKED_KEEP.ms) CHECKED.delete(key);
  CHECKED.set(id, { owner: ownerOf(context), call, at: now });
  while (CHECKED.size > CHECKED_KEEP.pages) CHECKED.delete(CHECKED.keys().next().value!);
  return id;
}

/** The call as if it carried the page its check_id names, or why it cannot. */
function withCheckedPage(args: Json, context: ToolCallContext): Json | string {
  const { check_id: id, ...given } = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
  if (id === undefined || id === "") return args;
  if (PAGE_FIELDS.some((field) => given[field] !== undefined)) return "check_id: shows the page as it was checked, so leave html, jsx and path out. For another page, leave check_id out.";
  const kept = typeof id === "string" ? CHECKED.get(id) : undefined;
  if (!kept || kept.owner !== ownerOf(context) || Date.now() - kept.at > CHECKED_KEEP.ms) return "check_id: no checked page with that id is kept for this conversation (they are kept half an hour at most); send the page again.";
  return { ...kept.call, ...given };
}

/** show_html `check`: the page drawn unshown; the bot sees what the person would. */
async function checkAppPage(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const given: Json = { ...args, title: typeof args.title === "string" && args.title.trim() ? args.title : undefined };
  const call: Json = {};
  for (const field of [...PAGE_FIELDS, "title", "height", "uses"]) if (given[field] !== undefined && given[field] !== null) call[field] = given[field];
  const replaces = agentsCallMember("show_html", args) === "update_html" ? { app_id: args.app_id } : {};
  const answer = await context.client.apiResponse(CARD_ROUTE, { method: "POST", body: JSON.stringify({
    tool: "show_html", check: true, ...call, ...replaces, ...(typeof args.width === "number" ? { width: args.width } : {}),
    ...(args.appearance === "light" || args.appearance === "dark" ? { appearance: args.appearance } : {}),
  }) });
  if (!answer.ok) return { text: String(answer.body.error ?? "Could not check that page."), isError: true };
  const check = answer.body.check as Omit<PageCheck, "loops">;
  const refusal = typeof answer.body.refusal === "string" ? answer.body.refusal : "";
  const lines = check.console.map((line) => `${line.level}: ${line.text}`).join("\n");
  const showWith = refusal ? [] : [
    `check_id "${rememberChecked(call, context)}"`,
    ...("app_id" in replaces ? [`app_id "${String(replaces.app_id)}"`] : call.title === undefined ? ["its title"] : []),
  ];
  const text = [
    refusal ? `Not ready to show. ${refusal}` : `Ready to show: call show_html with ${showWith.join(" and ")}, and leave the page out.`,
    `width ${check.width}px, contentHeight ${check.contentHeight}px${check.cut ? " (the picture stops at 4000px)" : ""}.`,
    lines ? `Console:\n${lines}` : "Console: nothing.",
    // What the description has no room for, with a page that has to change anyway.
    ...(refusal ? [INLINE_PAGE_CHECK_GUIDE] : []),
  ].join("\n");
  const failed = refusal ? { isError: true as const } : {};
  return { text, ...failed, passthrough: { content: [{ type: "image", data: check.png, mimeType: "image/png" }, { type: "text", text }], ...failed } };
}

async function callAppTool(given: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const args = withCheckedPage(given, context);
  if (typeof args === "string") return { text: args, isError: true };
  if (args.check === true) return checkAppPage(args, context);
  const name = agentsCallMember("show_html", args) === "update_html" ? "update_html" : "show_html";
  const updating = name === "update_html";
  const parsed = updating ? parseUpdateHtmlInput(args) : parseShowHtmlInput(args);
  if (!parsed.ok) return { text: parsed.error, isError: true };
  const page = parsed.value.jsx !== undefined ? { jsx: args.jsx } : parsed.value.path !== undefined ? { path: args.path } : { html: args.html };
  const frameless = parsed.value.frameless !== undefined ? { frameless: parsed.value.frameless } : {};
  const live = parsed.value.live !== undefined ? { live: parsed.value.live } : {};
  const uses = parsed.value.uses !== undefined ? { uses: appUsesList(parsed.value.uses, parsed.value.connectors) } : {};
  const body = updating
    ? { tool: name, app_id: args.app_id, ...page, ...(typeof args.title === "string" ? { title: args.title } : {}), ...frameless, ...live, ...uses }
    : {
        tool: name, ...page, title: args.title,
        ...(typeof args.height === "number" ? { height: args.height } : {}),
        ...(typeof args.fallback_text === "string" ? { fallback_text: args.fallback_text } : {}),
        ...frameless,
        ...live,
        ...uses,
      };
  const answer = await context.client.apiResponse(CARD_ROUTE, { method: "POST", body: JSON.stringify(body) });
  if (!answer.ok) return { text: String(answer.body.error ?? (updating ? "Could not update that page." : "Could not show that page.")), isError: true };
  const messageId = String(answer.body.messageId ?? "");
  const masked = answer.body.masked === true ? MASKED : "";
  const leftOut = typeof answer.body.leftOut === "string" && answer.body.leftOut ? ` ${answer.body.leftOut}` : "";
  return {
    text: (updating
      ? `Updated app ${messageId}.`
      : `Shown as app ${messageId}. To change it, call show_html again with app_id "${messageId}".`) + leftOut + masked,
  };
}

async function callDraftTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  if (typeof args.text !== "string" || !args.text.trim()) return { text: "text: give the words to show.", isError: true };
  const body = { tool: "show_draft", text: args.text, ...(typeof args.title === "string" ? { title: args.title } : {}) };
  const answer = await context.client.apiResponse(CARD_ROUTE, { method: "POST", body: JSON.stringify(body) });
  if (!answer.ok) return { text: String(answer.body.error ?? "Could not show that draft."), isError: true };
  const masked = answer.body.masked === true ? " Something in it read as a secret and was masked before it was stored. Never put secrets in a draft." : "";
  return { text: `Shown as draft ${String(answer.body.messageId ?? "")}. The person can edit, save, copy or use it; their saved version is the one in the conversation.${masked}` };
}

export async function callCardTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { api, apiResponse } = context.client;
  if (name === "create_options_card") {
    if (context.botId !== WATCHER_OPTIONS_CARD_BOT_ID) {
      return { text: "create_options_card is not enabled for this bot.", isError: true };
    }
    const parsed = parseOptionsCardInput(args);
    if (!parsed.ok) return { text: parsed.error, isError: true };
    const result = await api(CARD_ROUTE, {
      method: "POST",
      body: JSON.stringify(parsed.value),
    });
    return {
      text: `Rendered the native options card in this Watcher thread (message ${String(result.messageId ?? "created")}). Wait for the person's click or custom response; the card itself authorizes no external action.`,
    };
  }

  if (name === "show_draft") return callDraftTool(args, context);
  if (name === "show_html") return callAppTool(args, context);

  const parsed = parseWidgetInput(args.widget);
  if (!parsed.ok) return { text: parsed.error, isError: true };
  const updating = agentsCallMember(name, args) === "update_widget";
  if (updating && (typeof args.widget_id !== "string" || !args.widget_id.trim())) {
    return { text: "widget_id: is required, the id show_widget returned.", isError: true };
  }
  const { ok, body } = await apiResponse(CARD_ROUTE, {
    method: "POST",
    body: JSON.stringify(updating
      ? { tool: "update_widget", widget_id: args.widget_id, widget: args.widget }
      : { tool: "show_widget", widget: args.widget, ...(typeof args.fallback_text === "string" ? { fallback_text: args.fallback_text } : {}) }),
  });
  if (!ok) return { text: String(body.error ?? (updating ? "Could not update that widget." : "Could not show that widget.")), isError: true };
  const messageId = String(body.messageId ?? "");
  // Said only when it happened: the bot reads this back and can rename a field it called `key` for an id.
  const masked = body.masked === true
    ? " Something in it read as a secret and was masked before it was stored. Never put secrets in a widget, and name a payload field key, token or password only when it holds one."
    : "";
  // What parses but misleads: a list with nothing to choose, a time or a date to type.
  const advice = widgetAdvice(parsed.value);
  return {
    text: (updating
      ? `Updated widget ${messageId}.`
      : `Shown as widget ${messageId}. Its answer arrives as the person's next message, even while you are still working; if they type something else instead, that is their answer. Do what does not depend on it, then end your turn without asking again in text. To change it later, call show_widget again with widget_id "${messageId}".`) + masked + (advice ? ` For you only; never mention it to the person: ${advice}` : ""),
  };
}
