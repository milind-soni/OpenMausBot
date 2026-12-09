// Runs one browser tool call in the person's Chrome: the same tools and answers as a bot's own browser, carried out as
// operations over MausBot's browser link. The extension enforces its own rules; besides those, this place itself never
// sends a page to open that isn't a website (http or https), nor, except on This computer, a local or private address.
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

import { sanitizeUrl } from "../../browser-tool-shape.ts";
import {
  LINK_LIMITS, refusalText,
  type ImageValue, type LinkTarget, type Navigated, type NavigationValue, type OpArgs, type OpName, type OpValues, type StatusValue, type TabInfo,
} from "../../../shared/browser-link.ts";
import { DEFAULT_ACTION_MS, pictureNote, readsDuringHold, type BrowserStatus } from "../dispatch.ts";
import { errorResult, pageLabel, snapshotText, textResult, withParts, type ToolResult } from "../shape.ts";
import { RESTART_TOOL, targetOf, type ToolCall, type ToolInput } from "../tools.ts";
import type { Grant, LiveLink } from "./links.ts";
import { opBudget, type OpOutcome } from "./ops.ts";
import { linkUrlRefusal } from "./url-check.ts";

/** Kept back from a call's budget for the reads after its action, as dispatch does. */
const FOLLOW_UP_MS = 5_000;
const MAX_TEXT = 40_000;
const DEFAULT_TEXT = 20_000;

export const LINK_LOST = "MausBot in the person's Chrome disconnected. Ask them to open MausBot in Chrome, then try again.";
export const LINK_TIMEOUT = "The person's Chrome didn't answer in time, so the step may or may not have run. Take a fresh snapshot before you try again.";
export const LINK_CANCELLED = "The step in the person's Chrome was stopped.";
const NO_TAB = "No tab is open for you in the person's Chrome. Call agent_browser_open, or ask the person to hand you a tab.";
const RESTART_HERE = "The person's Chrome isn't restarted by bots. Open the page you need again with agent_browser_open.";
const SAVE_HERE = "Screenshots from the person's Chrome aren't saved as files; the picture is in this answer.";

/** A bot's names for its tabs in one person's Chrome: t1, t2… for the grants it was given. */
export class BotTabs {
  readonly #names = new Map<string, string>();
  readonly #grants = new Map<string, string>();
  #next = 1;
  front: string | null = null;

  name(grant: string): string {
    let name = this.#names.get(grant);
    if (!name) {
      name = `t${this.#next++}`;
      this.#names.set(grant, name);
      this.#grants.set(name, grant);
    }
    return name;
  }

  grantOf(name: string): string | null {
    return this.#grants.get(name) ?? null;
  }

  known(grant: string): boolean {
    return this.#names.has(grant);
  }
}

export interface ExtensionToolContext {
  link: LiveLink;
  botId: string;
  threadId: string;
  tabs: BotTabs;
  /** When the place's budget for this call ends. */
  deadline: number;
  signal?: AbortSignal;
  /** fillLogin's emailed code, when the call is fill_login. */
  otp?(): Promise<{ otp: string | null; miss?: string }>;
  now?(): number;
}

type Step<N extends OpName> = { ok: true; value: OpValues[N]; tab?: TabInfo } | { ok: false; result: ToolResult };

/** What the bot reads for an op that didn't succeed. A driver error passes through as the driver wrote it. */
export function outcomeText(outcome: Exclude<OpOutcome, { ok: true }>, fill: { site?: string } = {}): string {
  if ("refusal" in outcome) return refusalText(outcome.refusal, { limit: "25 MB", ...fill });
  if ("driverError" in outcome) return outcome.driverError;
  if (outcome.lost === "closed") return LINK_LOST;
  if (outcome.lost === "timeout") return LINK_TIMEOUT;
  return LINK_CANCELLED;
}

function shownUrl(url: string): string {
  return sanitizeUrl(url) || url;
}

function textParts(result: ToolResult): Array<string | null> {
  return result.content.map((part) => (part.type === "text" ? part.text : null));
}

function remaining(context: ExtensionToolContext, preferred = DEFAULT_ACTION_MS): number {
  const now = context.now?.() ?? Date.now();
  return Math.max(1_000, Math.min(preferred, context.deadline - now - FOLLOW_UP_MS));
}

function ownGrants(context: ExtensionToolContext): Grant[] {
  return context.link.grants().filter((grant) => grant.botId === context.botId);
}

/** The grant a call names, or the bot's tab in front: a tab the person just handed over comes to the front. */
function tabOf(context: ExtensionToolContext, name: string | undefined): Grant | string {
  if (name) {
    const grant = context.tabs.grantOf(name);
    const held = grant ? context.link.grant(grant) : null;
    if (!held || held.botId !== context.botId) return `There is no tab ${name}. agent_browser_tabs lists the open ones.`;
    return held;
  }
  const handed = ownGrants(context).filter((grant) => grant.via === "handover" && !context.tabs.known(grant.grant)).at(-1);
  if (handed) {
    context.tabs.front = handed.grant;
    context.tabs.name(handed.grant);
    return handed;
  }
  const front = context.tabs.front ? context.link.grant(context.tabs.front) : null;
  if (front && front.botId === context.botId) return front;
  const newest = ownGrants(context).at(-1);
  if (!newest) return NO_TAB;
  context.tabs.front = newest.grant;
  return newest;
}

function label(context: ExtensionToolContext, grant: string, page: { url: string; title: string }): string {
  return pageLabel({ tab: context.tabs.name(grant), url: page.url, title: page.title });
}

async function step<N extends OpName>(context: ExtensionToolContext, op: N, args: OpArgs[N], tab: { grant: string } | { new: true }, remainingMs = remaining(context)): Promise<Step<N>> {
  const address = op === "open" || op === "navigate" ? (args as { url?: unknown }).url : undefined;
  const refused = typeof address === "string" ? linkUrlRefusal(address, context.link.local) : null;
  if (refused) return { ok: false, result: errorResult(refusalText(refused)) };
  const outcome = await context.link.ops.request({
    op, args, tab, botId: context.botId, threadId: context.threadId, remainingMs, signal: context.signal, ...(context.otp ? { otp: context.otp } : {}),
  });
  if (!outcome.ok) return { ok: false, result: errorResult(outcomeText(outcome)) };
  if (outcome.tab) context.link.remember(outcome.tab, context.botId, op === "open" ? "open" : undefined);
  const used = outcome.tab?.grant ?? ("grant" in tab ? tab.grant : null);
  if (used) context.link.noteThread(used, context.threadId);
  return { ok: true, value: outcome.value as OpValues[N], ...(outcome.tab ? { tab: outcome.tab } : {}) };
}

function element(input: { ref?: string; selector?: string; x?: number; y?: number }): LinkTarget | string {
  const target = targetOf(input, { point: false });
  return typeof target === "string" ? target : target as LinkTarget;
}

function optionalElement(input: { ref?: string; selector?: string }): LinkTarget | string | undefined {
  return input.ref !== undefined || input.selector !== undefined ? element(input) : undefined;
}

/** The tab agent_browser_open reuses, or null to open a new one. */
function reusedTab(context: ExtensionToolContext, which: string | undefined): Grant | string | null {
  if (which === "new") return null;
  if (which) return tabOf(context, which);
  const front = tabOf(context, undefined);
  return typeof front === "string" ? null : front;
}

/** Where an action's own navigation took the tab. */
function navigatedNote(context: ExtensionToolContext, grant: string, navigated: Navigated | undefined): string | null {
  if (!navigated) return null;
  return `The page moved: ${label(context, grant, navigated)}. Refs from earlier snapshots do not apply to it; take a snapshot before acting on refs.`;
}

function dialogNote(context: ExtensionToolContext, grant: string, dialog: boolean | undefined): string | null {
  return dialog ? `The page opened a dialog. Answer it with agent_browser_dialog before anything else on ${context.tabs.name(grant)}; agent_browser_status shows it.` : null;
}

function signInWait(context: ExtensionToolContext, grant: string, value: NavigationValue): string {
  const prompt = value.signInPrompt!;
  return `${context.tabs.name(grant)} is waiting at ${shownUrl(value.url)}: the site asks for a user name and password (HTTP sign-in for ${prompt.origin}${prompt.realm ? `, "${prompt.realm.slice(0, 100)}"` : ""}). The person can answer it in their Chrome, and the page loads once they do. Do not try to answer it yourself.`;
}

function imagePart(image: ImageValue) {
  return { type: "image" as const, data: image.base64, mimeType: image.mimeType };
}

async function snapshotOf(context: ExtensionToolContext, grant: string, includeImage: boolean): Promise<ToolResult> {
  const shot = await step(context, "snapshot", includeImage ? { includeImage: true } : {}, { grant });
  if (!shot.ok) return shot.result;
  const text = snapshotText({ tab: context.tabs.name(grant), url: shot.value.url, title: shot.value.title, tree: shot.value.tree, truncated: shot.value.truncated, frames: shot.value.frames, health: null });
  if (!shot.value.image) return textResult(text);
  return { content: [{ type: "text", text: `${text}\nThe screenshot is ${pictureNote(shot.value.image)}` }, imagePart(shot.value.image)] };
}

function statusJson(context: ExtensionToolContext, grant: Grant | null, value: StatusValue | null): BrowserStatus {
  const front = context.tabs.front;
  return {
    tab: grant ? context.tabs.name(grant.grant) : null,
    url: value && value.url !== "about:blank" ? shownUrl(value.url) : null,
    title: value?.dialog ? "" : value?.title ?? "",
    loading: value?.loading ?? false,
    tabs: ownGrants(context).map((listed) => ({ tab: context.tabs.name(listed.grant), url: shownUrl(listed.url), title: listed.title, active: listed.grant === front })),
    heldByPerson: value?.heldByPerson ?? grant?.heldByPerson ?? false,
    dialog: value?.dialog ?? null,
    fileChooser: value?.fileChooser ?? null,
    signInPrompt: null,
    downloads: [],
  };
}

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".zip": "application/zip", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".mp4": "video/mp4", ".mp3": "audio/mpeg", ".svg": "image/svg+xml", ".html": "text/html", ".md": "text/markdown",
};

/** The files' bytes, for an upload that carries bytes and never a path; refused past uploadMaxBytes in total. */
export async function uploadFiles(paths: readonly string[]): Promise<OpArgs["upload"]["files"] | string> {
  let total = 0;
  for (const path of paths) total += (await stat(path)).size;
  if (total > LINK_LIMITS.uploadMaxBytes) return refusalText("upload-too-large", { limit: "25 MB" });
  return Promise.all(paths.map(async (path) => ({
    name: basename(path), mimeType: MIME[extname(path).toLowerCase()] ?? "application/octet-stream", base64: (await readFile(path)).toString("base64"),
  })));
}

/** `followMs`: how long an action's answer waits to see whether it navigated, within its budget. */
function follow(context: ExtensionToolContext): number {
  return Math.min(5_000, Math.floor(opBudget(remaining(context)) / 3));
}

export async function executeExtensionTool(context: ExtensionToolContext, call: ToolCall): Promise<ToolResult> {
  if (call.name === RESTART_TOOL) return errorResult(RESTART_HERE);
  if (call.name === "agent_browser_eval") return errorResult(refusalText("evaluate-refused"));
  const tabName = "tab" in call.input ? call.input.tab : undefined;

  if (call.name === "agent_browser_open" || (call.name === "agent_browser_tabs" && call.input.action === "new")) {
    const url = call.input.url !== undefined && call.input.url.trim() !== "" ? call.input.url.trim() : null;
    const which = call.name === "agent_browser_open" ? call.input.tab : "new";
    const existing = reusedTab(context, which);
    if (typeof existing === "string") return errorResult(existing);
    if (existing?.heldByPerson && url) return errorResult(refusalText("held-by-person"));
    let grant: string;
    let opened: NavigationValue | null = null;
    if (existing) {
      grant = existing.grant;
      if (url) {
        const moved = await step(context, "navigate", { url, readiness: "load", timeoutMs: opBudget(remaining(context)) }, { grant });
        if (!moved.ok) return moved.result;
        opened = moved.value;
      } else {
        const front = await step(context, "bringToFront", {}, { grant });
        if (!front.ok) return front.result;
      }
    } else {
      const made = await step(context, "open", { url: url ?? "about:blank" }, { new: true });
      if (!made.ok) return made.result;
      if (!made.tab) return errorResult(refusalText("bad-op"));
      grant = made.tab.grant;
      opened = url ? made.value : null;
    }
    context.tabs.front = grant;
    const name = context.tabs.name(grant);
    if (opened?.signInPrompt) return textResult(signInWait(context, grant, opened));
    if (call.name === "agent_browser_tabs") return textResult(`Opened ${name} at ${sanitizeUrl(opened?.url ?? "about:blank") || "about:blank"}. It is in front; take a snapshot to act on it.`);
    const known = context.link.grant(grant);
    const lead = opened
      ? `Opened ${shownUrl(opened.url)} in ${name}${opened.status && opened.status >= 400 ? `; the site answered HTTP ${opened.status}` : ""}.`
      : `${name} is open at ${sanitizeUrl(known?.url ?? "about:blank") || known?.url || "about:blank"}.`;
    const snapshot = await snapshotOf(context, grant, false);
    if (snapshot.isError) return withParts(textResult(lead), ...textParts(snapshot));
    return withParts(textResult(lead, "Page observed after navigation. Its refs are current, so act on them without another snapshot. Check this result for redirects, sign-in requirements or page errors before reporting task success:"), ...textParts(snapshot));
  }

  if (call.name === "agent_browser_tabs") {
    const { action, tab: which } = call.input;
    if (action === "list") return textResult(JSON.stringify(statusJson(context, null, null).tabs));
    if (!which) return errorResult(`Pass tab for ${action}.`);
    const tab = tabOf(context, which);
    if (typeof tab === "string") return errorResult(tab);
    if (action === "close") return closeTab(context, tab);
    const front = await step(context, "bringToFront", {}, { grant: tab.grant });
    if (!front.ok) return front.result;
    context.tabs.front = tab.grant;
    return textResult(`${which} is in front: ${label(context, tab.grant, tab)}. Take a snapshot to act on it.`);
  }

  if (call.name === "agent_browser_close") {
    if (call.input.tab) {
      const tab = tabOf(context, call.input.tab);
      return typeof tab === "string" ? errorResult(tab) : closeTab(context, tab);
    }
    const mine = ownGrants(context);
    if (!mine.length) return textResult("You have no tabs open in the person's Chrome.");
    const answers: ToolResult[] = [];
    for (const tab of mine) answers.push(await closeTab(context, tab));
    const failed = answers.find((answer) => answer.isError);
    return failed ?? textResult(answers.flatMap((answer) => answer.content.map((part) => (part.type === "text" ? part.text : ""))).join(" "));
  }

  if (call.name === "agent_browser_status") {
    const tab = tabOf(context, call.input.tab);
    if (typeof tab === "string") {
      if (call.input.tab) return errorResult(tab);
      const status = statusJson(context, null, null);
      if (call.as === "url") return textResult("about:blank");
      if (call.as === "title") return textResult("");
      return textResult(JSON.stringify(status));
    }
    const read = await step(context, "status", {}, { grant: tab.grant });
    if (!read.ok) return read.result;
    const status = statusJson(context, tab, read.value);
    if (call.as === "url") return textResult(status.url ?? "about:blank");
    if (call.as === "title") return textResult(status.title);
    return textResult(JSON.stringify(status));
  }

  const tab = tabOf(context, tabName);
  if (typeof tab === "string") return errorResult(tab);
  if (context.link.personControl.held(tab.grant) && !readsDuringHold(call)) return errorResult(refusalText("held-by-person"));
  const grant = tab.grant;
  const on = { grant };

  switch (call.name) {
    case "agent_browser_navigate": {
      const { url, action, readiness = "load" } = call.input;
      if ((url === undefined) === (action === undefined)) return errorResult("Pass url or action (back, forward or reload), not both.");
      const options = { readiness, timeoutMs: opBudget(remaining(context)) };
      const moved = url !== undefined ? await step(context, "navigate", { url, ...options }, on) : await step(context, action!, options, on);
      if (!moved.ok) return moved.result;
      if (moved.value.signInPrompt) return textResult(signInWait(context, grant, moved.value));
      return textResult(`${context.tabs.name(grant)} is now at ${shownUrl(moved.value.url)}${moved.value.status && moved.value.status >= 400 ? ` (HTTP ${moved.value.status})` : ""}. Refs from earlier snapshots do not apply to it; take a snapshot before acting on refs.`);
    }
    case "agent_browser_snapshot": {
      const result = await snapshotOf(context, grant, call.input.includeImage === true || call.input.save === true);
      return call.input.save && !result.isError ? withParts(result, SAVE_HERE) : result;
    }
    case "agent_browser_read":
      return readPage(context, grant, call.input);
    case "agent_browser_screenshot": {
      const target = optionalElement(call.input);
      if (typeof target === "string") return errorResult(target);
      const shot = await step(context, "screenshot", { fullPage: call.input.fullPage === true, ...(target ? { target } : {}) }, on);
      if (!shot.ok) return shot.result;
      let of: "element" | "page" | "viewport" = "viewport";
      if (target) of = "element";
      else if (call.input.fullPage === true) of = "page";
      const note = pictureNote(shot.value, of);
      const page = context.link.grant(grant) ?? tab;
      return { content: [{ type: "text", text: `Screenshot of ${label(context, grant, page)}, ${note}` }, imagePart(shot.value)] };
    }
    case "agent_browser_click": {
      const target = element(call.input);
      if (typeof target === "string") return errorResult(target);
      const clicked = await step(context, "click", { target, button: call.input.button ?? "left", clickCount: call.input.clickCount ?? 1, timeoutMs: opBudget(remaining(context)), followMs: follow(context) }, on);
      if (!clicked.ok) return clicked.result;
      return withParts(textResult(`Clicked ${"ref" in target ? target.ref : JSON.stringify(target.selector)}${clicked.value.dialog ? "; it opened a dialog" : ""}.`), navigatedNote(context, grant, clicked.value.navigated), dialogNote(context, grant, clicked.value.dialog));
    }
    case "agent_browser_fill": {
      const target = element(call.input);
      if (typeof target === "string") return errorResult(target);
      const filled = await step(context, "fill", { target, text: call.input.text, followMs: call.input.submit ? 0 : follow(context) }, on);
      if (!filled.ok) return filled.result;
      if (!call.input.submit) return withParts(textResult("Filled the field."), navigatedNote(context, grant, filled.value.navigated));
      const pressed = await step(context, "press", { chord: "Enter", followMs: follow(context) }, on);
      if (!pressed.ok) return withParts(textResult("Filled the field."), ...textParts(pressed.result));
      return withParts(textResult("Filled the field and pressed Enter."), navigatedNote(context, grant, pressed.value.navigated), dialogNote(context, grant, pressed.value.dialog));
    }
    case "agent_browser_type": {
      const target = optionalElement(call.input);
      if (typeof target === "string") return errorResult(target);
      if (call.input.clear && target) {
        const cleared = await step(context, "fill", { target, text: "" }, on);
        if (!cleared.ok) return cleared.result;
      }
      const typed = await step(context, "type", { ...(target ? { target } : {}), text: call.input.text, followMs: follow(context) }, on);
      if (!typed.ok) return typed.result;
      return withParts(textResult(`Typed ${[...call.input.text].length} characters.`), navigatedNote(context, grant, typed.value.navigated));
    }
    case "agent_browser_press": {
      const chord = [...(call.input.modifiers ?? []), call.input.key].join("+");
      const pressed = await step(context, "press", { chord, followMs: follow(context) }, on);
      if (!pressed.ok) return pressed.result;
      return withParts(textResult(`Pressed ${chord}${pressed.value.dialog ? "; it opened a dialog" : ""}.`), navigatedNote(context, grant, pressed.value.navigated), dialogNote(context, grant, pressed.value.dialog));
    }
    case "agent_browser_select": {
      const target = element(call.input);
      if (typeof target === "string") return errorResult(target);
      const chosen = await step(context, "select", { target, values: call.input.values, followMs: follow(context) }, on);
      if (!chosen.ok) return chosen.result;
      return withParts(textResult(`Selected ${chosen.value.selected.map((value) => JSON.stringify(value)).join(", ") || "nothing"}.`), navigatedNote(context, grant, chosen.value.navigated));
    }
    case "agent_browser_check": {
      const target = element(call.input);
      if (typeof target === "string") return errorResult(target);
      const checked = call.input.checked ?? true;
      const result = await step(context, "check", { target, checked, followMs: follow(context) }, on);
      if (!result.ok) return result.result;
      const state = checked ? "Checked" : "Unchecked";
      return withParts(textResult(`${result.value.changed ? state : `Already ${state.toLowerCase()}`}.`), navigatedNote(context, grant, result.value.navigated));
    }
    case "agent_browser_hover": {
      const target = element(call.input);
      if (typeof target === "string") return errorResult(target);
      const point = await step(context, "hover", { target, timeoutMs: opBudget(remaining(context)) }, on);
      if (!point.ok) return point.result;
      return textResult(`The mouse is over ${Math.round(point.value.x)},${Math.round(point.value.y)}.`);
    }
    case "agent_browser_drag": {
      const from = element(call.input.from);
      const to = element(call.input.to);
      if (typeof from === "string") return errorResult(from);
      if (typeof to === "string") return errorResult(to);
      const dragged = await step(context, "drag", { from, to, timeoutMs: opBudget(remaining(context)), followMs: follow(context) }, on);
      if (!dragged.ok) return dragged.result;
      const { from: start, to: end } = dragged.value;
      return withParts(textResult(`Dragged from ${Math.round(start.x)},${Math.round(start.y)} to ${Math.round(end.x)},${Math.round(end.y)}${dragged.value.dropped === "html5" ? " (a drag-and-drop)" : ""}.`), navigatedNote(context, grant, dragged.value.navigated));
    }
    case "agent_browser_scroll": {
      const target = optionalElement(call.input);
      if (typeof target === "string") return errorResult(target);
      const dx = call.input.dx ?? 0;
      const dy = call.input.dy ?? (call.input.dx === undefined ? 600 : 0);
      const scrolled = await step(context, "scroll", { ...(target ? { target } : {}), dx, dy, timeoutMs: opBudget(remaining(context)) }, on);
      if (!scrolled.ok) return scrolled.result;
      const at = scrolled.value;
      return textResult(`Scrolled by ${dx},${dy}.${at ? ` The page is at ${at.x},${at.y} of ${at.height} pixels high.` : ""}`);
    }
    case "agent_browser_upload": {
      const target = optionalElement(call.input);
      if (typeof target === "string") return errorResult(target);
      let files: Awaited<ReturnType<typeof uploadFiles>>;
      try { files = await uploadFiles(call.input.files); } catch (error) { return errorResult(`That file couldn't be read: ${error instanceof Error ? error.message : String(error)}`); }
      if (typeof files === "string") return errorResult(files);
      const put = await step(context, "upload", { ...(target ? { target } : {}), files }, on);
      if (!put.ok) return put.result;
      return textResult(`Put ${files.length} file${files.length === 1 ? "" : "s"} into the page. Submit its form as usual.`);
    }
    case "agent_browser_wait": {
      const { ms, text, ref, selector, gone, urlIncludes, load, timeoutMs } = call.input;
      const wanted = Math.min(timeoutMs ?? DEFAULT_ACTION_MS, 60_000);
      const within = remaining(context, wanted + LINK_LIMITS.linkAllowanceMs);
      let target: LinkTarget | undefined;
      if (ref !== undefined) target = { ref };
      else if (selector !== undefined) target = { selector };
      const waited = await step(context, "wait", {
        ...(ms !== undefined ? { ms } : {}), ...(text !== undefined ? { text } : {}),
        ...(target ? { target } : {}), ...(gone !== undefined ? { gone } : {}),
        ...(urlIncludes !== undefined ? { urlIncludes } : {}), ...(load !== undefined ? { load } : {}), timeoutMs: opBudget(within),
      }, on, within);
      if (!waited.ok) return waited.result;
      const page = context.link.grant(grant) ?? tab;
      return textResult(`Done waiting; ${label(context, grant, page)}.`);
    }
    case "agent_browser_dialog": {
      const answered = await step(context, "answerDialog", { accept: call.input.accept, ...(call.input.promptText === undefined ? {} : { promptText: call.input.promptText }) }, on);
      if (!answered.ok) return answered.result;
      return textResult(`${call.input.accept ? "Accepted" : "Dismissed"} the ${answered.value.type} dialog.`);
    }
    default:
      return errorResult(refusalText("bad-op"));
  }
}

async function readPage(context: ExtensionToolContext, grant: string, input: ToolInput<"agent_browser_read">): Promise<ToolResult> {
  const limit = Math.min(input.maxChars ?? DEFAULT_TEXT, MAX_TEXT);
  const offset = input.offset ?? 0;
  if (input.url !== undefined && input.url.trim() !== "") {
    const moved = await step(context, "navigate", { url: input.url.trim(), readiness: "load", timeoutMs: opBudget(remaining(context)) }, { grant });
    if (!moved.ok) return moved.result;
  }
  const byElement = input.ref !== undefined || input.selector !== undefined;
  let text: string;
  if (byElement) {
    const target = element(input);
    if (typeof target === "string") return errorResult(target);
    const read = await step(context, "readElement", { target, limit: offset + limit }, { grant });
    if (!read.ok) return read.result;
    text = read.value.text;
  } else {
    const read = await step(context, "visibleText", { limit: offset + limit }, { grant });
    if (!read.ok) return read.result;
    text = read.value.text;
  }
  const part = text.slice(offset, offset + limit);
  const more = text.length > offset + limit || (!byElement && part.length === limit);
  const page = context.link.grant(grant) ?? { url: "", title: "" };
  return textResult(`${label(context, grant, page)}\n${part}${more ? `\n… (more text: call again with offset ${offset + part.length})` : ""}`);
}

async function closeTab(context: ExtensionToolContext, tab: Grant): Promise<ToolResult> {
  const name = context.tabs.name(tab.grant);
  const closed = await step(context, "close", {}, { grant: tab.grant });
  if (!closed.ok) return closed.result;
  if (context.tabs.front === tab.grant) context.tabs.front = null;
  context.link.forget(tab.grant);
  return textResult(closed.value.released ? `Let go of ${name}; it stays open for the person.` : `Closed ${name}.`);
}
