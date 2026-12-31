// before() and after() run inside the call's lane, so no other call clears its lists or moves its page between them.
import { join } from "node:path";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";

import { redactSecretsInText, scrubHeldSecrets } from "../shared/redact.ts";
import { BrowserEvidence, type StepRecord } from "./browser-evidence.ts";
import { DATA_DIR } from "./config.ts";
import {
  PageHealthReader, healthLine, reduceRequest, sampleHealth, sanitizePageText, unansweredWorthSaying,
  type FailedRequest, type HealthDelta, type RelayRead,
} from "./browser-page-health.ts";
import { RelayPorts, RelayTimeout, relay, relayPorts, relayTarget, type RelayAnswer, type RelayTarget } from "./browser-relay.ts";
import { attachesToChrome, type BrowserSpawnSpec } from "./browser-runtime.ts";
import type { RemoteEngine, RemoteOf } from "./browser-remote.ts";
import { planAction, PLANNED_TOOLS, type PlannedRead, type TapeEntry } from "./browser-plan.ts";
import { OBSERVE_PAGE_SCRIPT, parsePageText, sanitizeUrl, scrubBrowserResult, type PageState } from "./browser-tool-shape.ts";
import { browserEgress } from "./browser/egress/registry.ts";
import type { indexTargets, NativeRef } from "./browser/agent-pointer.ts";
import { browserInputLog, type BrowserInputLog } from "./browser/input-log.ts";
import { chromeLauncher } from "./browser/chrome/launcher.ts";

export interface StepContext {
  botId: string;
  botName: string;
  threadId: string;
  generation: string;
  turnId: () => string | null;
  record: boolean;
  label?: string;
  /** The call's caller gave up: work in the person's Chrome is cancelled. */
  signal?: AbortSignal;
}

export function stepContext(bot: { id: string; name: string; recordBrowserSteps?: boolean }, turn: { threadId: string; generation: string }, turnId: () => string | null): StepContext {
  return { botId: bot.id, botName: bot.name, threadId: turn.threadId, generation: turn.generation, turnId, record: bot.recordBrowserSteps === true };
}

export interface StepCall {
  session: string;
  spec: BrowserSpawnSpec;
  tool: string;
  args: Record<string, unknown>;
  ctx?: StepContext;
  /** A person took the browser, or it became uncertain or is closing: capture nothing more. */
  stopped(): boolean;
  alive(): boolean;
  resize(): Promise<void>;
}

export interface Box { x: number; y: number; w: number; h: number }
export interface Marker extends Box { approx?: true }

/** `frame`: focus is inside a same-origin frame (rect is the frame's) or a cross-origin one no page script can see into. */
interface Focus { role: string; name: string; editable: boolean; valueLength: number; secret: boolean; rect: Box; frame?: "same" | "cross" | null }
export interface Geometry { url: string; title: string; vw: number; vh: number; dpr: number; sx: number; sy: number; focus: Focus | null; unmasked: number; loadedAt?: number }

interface StepState {
  startedAt: number;
  /** When the engine got the action: whatever it stamps later is the action's. */
  actionAt: number;
  action: boolean;
  recorded: boolean;
  aliveBefore: boolean | null;
  /** No daemon answered before the call, so its lists hold only this call's news (a daemon that outlived Chrome keeps old ones). */
  noDaemon: boolean;
  wasRunning: boolean;
  late: HealthDelta | null;
  geometry: Geometry | null;
  box: Box | null;
  target: { selector: string; role?: string; name?: string; inFrame: boolean } | null;
  /** The target was disabled just before the action. */
  disabled: boolean;
  /** The page a fill or type started on: one it left, or a line it submitted, may clear its field. */
  typedOn: { url: string; loadedAt?: number } | null;
}

const ACTIONS = new Set(["open", "click", "fill", "type", "press", "check", "uncheck", "select", "scroll", "back", "forward", "reload", "tab_new", "tab_switch", "tab_close", "eval", "close"]
  .map((name) => `agent_browser_${name}`));
/** Actions on a target whose success agent-browser 0.37.0 reports for a disabled one, and for a fill or type that landed
 * elsewhere (a non-text target writes into the field focused before; a ref whose element the page replaced writes nowhere). */
const ON_TARGET = new Set(["click", "dblclick", "check", "uncheck", "fill", "type"].map((name) => `agent_browser_${name}`));
const TYPING = new Set(["agent_browser_fill", "agent_browser_type"]);
const verb = (tool: string) => tool.replace("agent_browser_", "");
/** A disabled target, or text that is not in it afterwards: the bot hears it as an error. */
export const disabledTarget = (tool: string) => `The ${verb(tool)} reported done, but its target was disabled, so nothing happened. Wait until the page enables it, or check what the page still needs first.`;
export const textNotLanded = (tool: string) => `The ${verb(tool)} reported done, but its target does not hold the text afterwards: it may not be a text field, or the page replaced it since the last snapshot. Take a new snapshot and use its refs.`;

/** Letters and digits only, so a field that formats what it holds (a phone number, a card) still matches. */
const comparable = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Whether the element `selector` names holds `text` (a field's value, else its text); null when that cannot be told. */
async function holdsText(read: RelayRead, selector: string, text: string): Promise<boolean | null> {
  const wanted = comparable(text);
  if (!wanted) return null;
  const value = await read({ action: "inputvalue", selector });
  if (!value?.success) return null;
  const held = typeof value.data?.value === "string" ? comparable(value.data.value) : "";
  // A field with a length limit keeps the start of the text.
  if (held) return held.includes(wanted) || wanted.startsWith(held);
  const inner = await read({ action: "innertext", selector });
  return inner?.success ? comparable(String(inner.data?.text ?? "")).includes(wanted) : null;
}

const REFS_RESET = new Set(["open", "tab_new", "tab_switch", "tab_close", "close"].map((name) => `agent_browser_${name}`));

const PASS_MS = 1_000;
/** The status read of a session whose engine is remote: one round trip through its relay, from wherever this home is. */
const REMOTE_PROBE_MS = 2_000;

/** Where a session's reads go: the home's own daemon on `port`, or the session's remote engine. */
interface Probe { port: number; connected: boolean; remote: RemoteEngine | null }
const SETTLE_CAP_MS = 1_500;
const FRAME_WAIT_MS = 300;
/** Headless full Chrome on macOS (Chrome for Testing 152) sometimes stalls 10-20 s on a fresh browser's first capture. */
const SCREENSHOT_MS = 12_000;
const JPEG_QUALITY = 70;
const CODE_LATCH_MS = 60_000;
const FRESH_IMAGE_MS = 2_000;

const RELAUNCHED = "The browser had stopped and was started again during this call: pages, refs and form input from before are gone. Take a snapshot before acting on refs.";
/** Said when a page answers 403 to the headless shell: many sites refuse it, and only the person can bring a real Chrome. */
export const SHELL_REFUSED = "This page answered 403 Forbidden, and this built-in browser is Chromium's headless shell (Google Chrome is not installed on this computer), which many sites refuse. If the site keeps refusing it, do not try to get around the block: tell the person that once they install Google Chrome the built-in browser uses it instead, or that they can open the site and sign in themselves in their own browser or on their Local VM.";

/** Read-only; reports how much the focused element holds, never its value. A cross-origin frame stops the focus walk. */
export const GEOMETRY_SCRIPT = `(() => {
  const SECRET = /pass|pwd|otp|one.?time|2fa|mfa|security.?code|verif\\w*.?code|cvc|cvv|card.?num|cc.?num/i;
  const AUTO = /(?:^|\\s)(?:current-password|new-password|one-time-code|cc-number|cc-csc)(?:\\s|$)/i;
  const tag = (el) => String(el.tagName || "").toLowerCase();
  const attr = (el, name) => (el.getAttribute && el.getAttribute(name)) || "";
  const label = (el) => {
    if (attr(el, "aria-label")) return attr(el, "aria-label");
    if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.innerText || l.textContent || "").join(" ");
    return attr(el, "placeholder") || attr(el, "title") || attr(el, "name");
  };
  const field = (el) => tag(el) === "input" || tag(el) === "textarea";
  const secret = (el) => field(el) && (el.type === "password" || AUTO.test(attr(el, "autocomplete")) ||
    SECRET.test([el.name, el.id, label(el), attr(el, "placeholder")].join(" ")));
  const shown = (el) => {
    const view = el.ownerDocument.defaultView || window;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.right < 0 || r.top > view.innerHeight || r.left > view.innerWidth) return false;
    const s = view.getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0;
  };
  const inside = (el) => { try { return el.contentDocument || null; } catch { return null; } };
  const showing = (el) => field(el) && el.value && el.type !== "password" && secret(el) && shown(el);
  let unmasked = Array.from(document.querySelectorAll("input, textarea")).some(showing) ? 1 : 0;
  // Then open shadow roots and same-origin frames, within a bound.
  const roots = [{ root: document, owner: null }];
  let seen = 0;
  scan: for (let i = 0; i < roots.length && !unmasked; i++) {
    const { root, owner } = roots[i];
    if (owner && !shown(owner)) continue;
    for (const el of root.querySelectorAll("*")) {
      if (++seen > 50000) break scan;
      if (el.shadowRoot) roots.push({ root: el.shadowRoot, owner });
      const t = tag(el);
      if (t === "iframe" || t === "frame") { const doc = inside(el); if (doc) roots.push({ root: doc, owner: el }); }
      else if (root !== document && showing(el)) { unmasked = 1; break scan; }
    }
  }
  let a = document.activeElement;
  let frame = null;
  for (let depth = 0; a && depth < 20; depth++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    if (tag(a) !== "iframe" && tag(a) !== "frame") break;
    const doc = inside(a);
    if (!doc) { frame = "cross"; break; }
    if (!doc.activeElement || doc.activeElement === doc.body || doc.activeElement === doc.documentElement) break;
    a = doc.activeElement;
    frame = "same";
  }
  let focus = null;
  if (a && a !== document.body && a !== document.documentElement) {
    const t = tag(a);
    const kinds = { checkbox: "checkbox", radio: "radio", button: "button", submit: "button", range: "slider", search: "searchbox" };
    const role = attr(a, "role") || (t === "input" ? kinds[a.type] || "textbox" : t === "textarea" ? "textbox" : t === "select" ? "combobox" :
      t === "button" ? "button" : t === "a" ? "link" : a.isContentEditable ? "textbox" : t);
    const r = a.getBoundingClientRect();
    const name = String(label(a) || "").slice(0, 200);
    focus = { role, name, editable: Boolean(a.isContentEditable || (field(a) && !a.readOnly && !a.disabled)),
      valueLength: typeof a.value === "string" ? a.value.length : a.isContentEditable ? (a.innerText || "").length : 0,
      secret: frame === "cross" ? SECRET.test(name + " " + attr(a, "name")) : secret(a), rect: { x: r.x, y: r.y, w: r.width, h: r.height }, frame };
  }
  return JSON.stringify({ url: location.href, title: document.title, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY, focus, unmasked, loadedAt: performance.timeOrigin });
})()`;

const PAGE_SCRIPT = "JSON.stringify({ url: location.href, loadedAt: performance.timeOrigin })";

/** PAGE_SCRIPT with `typed`: whether the focused element is an editable field holding text; null inside a frame of another site. */
export const TYPED_PAGE_SCRIPT = `(() => {
  let a = document.activeElement;
  let typed = false;
  for (let depth = 0; a && depth < 20; depth++) {
    if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
    const t = String(a.tagName || "").toLowerCase();
    if (t !== "iframe" && t !== "frame") break;
    let doc = null;
    try { doc = a.contentDocument; } catch {}
    if (!doc) { a = null; typed = null; break; }
    a = doc.activeElement;
  }
  if (a) {
    const t = String(a.tagName || "").toLowerCase();
    const editable = a.isContentEditable || ((t === "input" || t === "textarea") && !a.readOnly && !a.disabled);
    typed = Boolean(editable && (typeof a.value === "string" ? a.value.length : (a.innerText || "").length) > 0);
  }
  return JSON.stringify({ url: location.href, loadedAt: performance.timeOrigin, typed });
})()`;

/** False when a fill or type the engine called done left no text in the focused field; null when that cannot be told. */
function typedLanded(geometry: Geometry | null, raw: unknown): boolean | null {
  if (geometry) return geometry.focus?.frame === "cross" ? null : Boolean(geometry.focus?.editable && geometry.focus.valueLength > 0);
  let parsed: unknown = raw;
  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth++) {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  const typed = record(parsed)?.typed;
  return typeof typed === "boolean" ? typed : null;
}

const FRAME_SCRIPT = "new Promise((r) => { const t = setTimeout(() => r(0), 250); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(1); })); })";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

function parseGeometry(value: unknown): Geometry | null {
  let parsed: unknown = value;
  for (let depth = 0; depth < 2 && typeof parsed === "string"; depth++) {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  const page = record(parsed);
  if (!page || typeof page.url !== "string") return null;
  const focus = record(page.focus);
  const rect = record(focus?.rect);
  return {
    url: page.url, title: typeof page.title === "string" ? page.title : "",
    vw: finite(page.vw) ?? 0, vh: finite(page.vh) ?? 0, dpr: finite(page.dpr) ?? 1, sx: finite(page.sx) ?? 0, sy: finite(page.sy) ?? 0,
    focus: focus ? {
      role: String(focus.role ?? ""), name: String(focus.name ?? ""), editable: focus.editable === true, valueLength: finite(focus.valueLength) ?? 0,
      secret: focus.secret === true, rect: { x: finite(rect?.x) ?? 0, y: finite(rect?.y) ?? 0, w: finite(rect?.w) ?? 0, h: finite(rect?.h) ?? 0 },
      frame: focus.frame === "same" || focus.frame === "cross" ? focus.frame : null,
    } : null,
    unmasked: finite(page.unmasked) ?? 0,
    ...(finite(page.loadedAt) !== null ? { loadedAt: finite(page.loadedAt)! } : {}),
  };
}

function pageKey(href: string): string | null {
  try { const url = new URL(href); return `${url.origin}${url.pathname}${url.search}`; } catch { return null; }
}

export class RefIndex {
  private refs = new Map<string, NativeRef>();

  values(): Iterable<NativeRef> { return this.refs.values(); }
  entries(): Iterable<[string, NativeRef]> { return this.refs.entries(); }

  replace(texts: readonly string[], refs?: unknown): void {
    this.refs.clear();
    const frames: { indent: number; ref?: string }[] = [];
    for (const text of texts) {
      for (const line of text.split("\n")) {
        const item = /^(\s*)- ([^\s"[\]]+)(?: "((?:[^"\\]|\\.)*)")?/u.exec(line);
        if (!item) continue;
        const indent = item[1]!.length;
        while (frames.length && frames.at(-1)!.indent >= indent) frames.pop();
        const ref = /^\s+\[(?:[^\]\n]*, )?ref=(e\d+)\]/u.exec(line.slice(item[0].length))?.[1];
        let name = item[3] ?? "";
        try { name = JSON.parse(`"${name}"`) as string; } catch {}
        const frameRef = frames.length === 1 ? frames[0]!.ref : undefined;
        if (ref) this.refs.set(ref, { role: item[2]!, name, inFrame: frames.length > 0, ...(frameRef && { frameRef }) });
        if (item[2]!.toLowerCase() === "iframe") frames.push({ indent, ref });
      }
    }
    for (const [ref, value] of Object.entries(record(refs) ?? {})) {
      const known = this.refs.get(ref);
      const entry = record(value);
      if (!entry) continue;
      this.refs.set(ref, { ...known, role: String(entry.role ?? known?.role ?? ""), name: String(entry.name ?? known?.name ?? ""), inFrame: known?.inFrame ?? false });
    }
  }

  clear(): void { this.refs.clear(); }

  get(selector: string): NativeRef | undefined {
    const ref = /^@?(e\d+)$/u.exec(selector.trim())?.[1];
    return ref ? this.refs.get(ref) : undefined;
  }
}

const SECRET_TARGET = /pass|pwd|otp|one.?time|2fa|mfa|security.?code|verif\w*.?code|cvc|cvv|card.?num|cc.?num|\bpin\b|ssn|secret|token/iu;

/** Typed text is scrubbed of held secrets and masked outright for any field that looks secret. */
export function stepLabel(tool: string, args: Record<string, unknown>, ref?: { role: string; name: string }, focus?: Focus | null, botId?: string): string {
  const q = (text: unknown) => JSON.stringify(sanitizePageText(String(text ?? ""), 80, botId));
  const selector = typeof args.selector === "string" ? args.selector : "";
  const element = ref
    ? `${ref.name.trim() ? `the ${q(ref.name.trim())} ` : "a "}${sanitizePageText(ref.role, 40) || "element"}`
    : selector ? `the element ${q(selector)}` : "the page";
  const typed = () => {
    const raw = String(args.text ?? "");
    const hint = `${ref?.role ?? ""} ${ref?.name ?? ""} ${selector}`;
    if (SECRET_TARGET.test(hint) || focus?.secret) return "••••";
    return q(redactSecretsInText(scrubHeldSecrets(raw, botId), botId));
  };
  switch (tool.replace(/^agent_browser_/u, "")) {
    case "open": return typeof args.url === "string" && args.url ? `Opened ${sanitizeUrl(args.url) || "a page"}` : "Opened the browser";
    case "click": return `Clicked ${element}${args.newTab === true ? " to open it in a new tab" : ""}`;
    case "fill": return `Filled ${element} with ${typed()}`;
    case "type": return `Typed ${typed()} into ${element}`;
    // One character pressed into a secret field is typing, masked like it.
    case "press": return `Pressed ${focus?.secret && [...String(args.key ?? "")].length === 1 ? "••••" : q(args.key)}${focus?.name ? ` in the ${q(focus.name)} ${sanitizePageText(focus.role, 40)}` : ""}`;
    case "check": return `Checked ${element}`;
    case "uncheck": return `Unchecked ${element}`;
    case "select": return `Chose ${Array.isArray(args.values) ? args.values.slice(0, 3).map(q).join(", ") : q(args.value)} in ${element}`;
    case "scroll": return `Scrolled ${["up", "down", "left", "right"].includes(String(args.direction)) ? args.direction : "down"}${typeof args.amount === "number" ? ` ${Math.round(args.amount)} px` : ""}${selector ? ` in ${element}` : ""}`;
    case "back": return "Went back";
    case "forward": return "Went forward";
    case "reload": return "Reloaded the page";
    case "tab_new": return typeof args.url === "string" && args.url ? `Opened a new tab at ${sanitizeUrl(args.url) || "a page"}` : "Opened a new tab";
    case "tab_switch": return `Switched to tab ${q(args.tab)}`;
    case "tab_close": return args.tab === undefined ? "Closed the tab" : `Closed tab ${q(args.tab)}`;
    case "eval": return "Ran a script on the page";
    case "close": return "Closed the browser";
    case "restart_browser": return "Restarted the browser";
    default: return `Used ${sanitizePageText(tool, 60, botId)}`;
  }
}

/** Only a box read before the action counts: afterwards the engine may resolve the ref to another element. */
export function markerFor(box: Box | null, before: Geometry | null, after: Geometry | null, options: { navigated: boolean; inFrame: boolean }): { marker: Marker | null; why: string | null } {
  if (!box) return { marker: null, why: "no-target" };
  if (options.navigated) return { marker: null, why: "navigated" };
  if (options.inFrame) return { marker: null, why: "in-frame" };
  if (!before || !after || after.vw <= 0 || after.vh <= 0) return { marker: null, why: "no-geometry" };
  const dx = after.sx - before.sx, dy = after.sy - before.sy;
  const visible = (b: Box, w: number, h: number) => b.x < w && b.y < h && b.x + b.w > 0 && b.y + b.h > 0;
  let shown: Box;
  let approx = false;
  if (dx === 0 && dy === 0) {
    if (!visible(box, before.vw, before.vh)) return { marker: null, why: "scrolled-inside-page" };
    shown = box;
  } else {
    shown = { x: box.x - dx, y: box.y - dy, w: box.w, h: box.h };
    approx = true;
    if (!visible(shown, after.vw, after.vh)) return { marker: null, why: "moved-off-screen" };
  }
  const dpr = after.dpr > 0 ? after.dpr : 1;
  const left = Math.max(0, shown.x), top = Math.max(0, shown.y);
  const right = Math.min(after.vw, shown.x + shown.w), bottom = Math.min(after.vh, shown.y + shown.h);
  const marker: Marker = { x: Math.round(left * dpr), y: Math.round(top * dpr), w: Math.round((right - left) * dpr), h: Math.round((bottom - top) * dpr) };
  return { marker: approx ? { ...marker, approx: true } : marker, why: null };
}

/** Secret when either focus looks secret: typing lands in the field the call named, which may only have taken focus during it. */
function labelFocus(before: Focus | null, after: Focus | null): Focus | null {
  const focus = before ?? after;
  return focus && !focus.secret && after?.secret ? { ...focus, secret: true } : focus;
}

interface SessionSteps {
  running: boolean;
  refs: RefIndex;
  /** After fill_login typed a one-time code: no screenshot until this time or until the page leaves `codeUrl`. */
  codeUntil: number;
  codeUrl: string | null;
  /** Typed into a secret-looking field in a cross-origin frame (a card field): no screenshot until the page leaves this address. */
  secretPage: string | null;
  image: { path: string; at: number } | null;
}

/** Held secrets and key-shaped text out of every text in a step: a title, console line or label can echo them. */
function clean(entry: StepRecord): StepRecord {
  const { v, step, at, threadId, generation, image, botId, turnId, ...rest } = entry;
  return { ...(scrubBrowserResult(rest, redactSecretsInText) as Record<string, unknown>), v, step, at, threadId, generation, image, botId, turnId };
}

function textsOf(result: unknown): string[] {
  const content = record(result)?.content;
  return Array.isArray(content) ? content.flatMap((part) => typeof record(part)?.text === "string" ? [record(part)!.text as string] : []) : [];
}

function engineData(result: unknown): Record<string, unknown> | null {
  return record(record(record(record(result)?.structuredContent)?.response)?.data);
}

export class BrowserSteps {
  readonly ports: RelayPorts;
  readonly health: PageHealthReader;
  readonly evidence: BrowserEvidence | null;
  private sessions = new Map<string, SessionSteps>();
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private shellForWantOfChrome: () => boolean;
  private inputLog: BrowserInputLog;
  private remote: RemoteOf = () => null;
  /** A planned action's answers (browser-plan.ts), for its own before() and after(): each read is answered once. */
  private tapes = new Map<string, { phase: "before" | "after"; before: Array<TapeEntry & { used?: true }>; after: Array<TapeEntry & { used?: true }> }>();

  constructor(options: { ports: RelayPorts; evidence: BrowserEvidence | null; health?: PageHealthReader; now?: () => number; sleep?: (ms: number) => Promise<void>; shellForWantOfChrome?: () => boolean; inputLog?: BrowserInputLog }) {
    this.ports = options.ports;
    this.inputLog = options.inputLog ?? browserInputLog;
    this.shellForWantOfChrome = options.shellForWantOfChrome ?? (() => chromeLauncher.runsShellForWantOfChrome());
    this.evidence = options.evidence;
    this.health = options.health ?? new PageHealthReader();
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private session(session: string): SessionSteps {
    let state = this.sessions.get(session);
    if (!state) {
      state = { running: false, refs: new RefIndex(), codeUntil: 0, codeUrl: null, secretPage: null, image: null };
      this.sessions.set(session, state);
    }
    return state;
  }

  refs(session: string): RefIndex { return this.session(session).refs; }

  async captureRefs(call: StepCall, view: unknown, anchors: ReturnType<typeof indexTargets>) {
    if (record(view)?.isError === true) return;
    const refs = new RefIndex();
    refs.replace(textsOf(view), engineData(view)?.refs);
    const index = await anchors;
    if (!index || !call.alive() || call.stopped()) return;
    await index.bind(refs.entries()).catch(() => {});
    return { refs, review: index.review };
  }

  /** Sessions whose engine runs elsewhere (browser-remote.ts) read there; set once by the host. */
  useRemote(remote: RemoteOf): void { this.remote = remote; }

  /** Whether this call goes as one plan beside Chrome: an unrecorded page action on a session whose engine is remote. */
  planned(call: StepCall): boolean { return call.ctx?.record !== true && PLANNED_TOOLS.has(call.tool) && this.remote(call.session) !== null; }

  /** The reads before() and after() make for an unrecorded call, as they make them (a recorded one makes more). */
  plannedReads(call: StepCall): { before: PlannedRead[]; after: PlannedRead[] } {
    const selector = typeof call.args.selector === "string" ? call.args.selector : "";
    const text = typeof call.args.text === "string" ? call.args.text : "";
    const typing = TYPING.has(call.tool) && text !== "";
    const health: PlannedRead[] = [{ body: { action: "console" }, health: true }, { body: { action: "errors" }, health: true }, { body: { action: "requests", status: "400-599" }, health: true }];
    return {
      before: ACTIONS.has(call.tool) ? [
        ...health, { body: { action: "console", clear: true } }, { body: { action: "requests", clear: true } },
        ...(ON_TARGET.has(call.tool) && selector ? [{ body: { action: "isenabled", selector } }, ...(TYPING.has(call.tool) ? [{ body: { action: "evaluate", script: PAGE_SCRIPT } }] : [])] : []),
      ] : [],
      after: [
        // after() reads the typed page only after a fill or type that succeeded: a refused one reads the plain page.
        ...(typing ? [{ body: { action: "evaluate", script: TYPED_PAGE_SCRIPT } }] : []),
        { body: { action: "evaluate", script: PAGE_SCRIPT } },
        ...(typing && selector && !/[\r\n]/u.test(text) ? [{ body: { action: "inputvalue", selector } }] : []),
        ...health,
      ],
    };
  }

  /** The call's action and the reads around it as one plan (browser-plan.ts); the engine to finish the call with. */
  plan(call: StepCall, remote: RemoteEngine, start: () => void, actionMs: number): Promise<RemoteEngine> {
    return planAction({ remote, tool: call.tool, args: call.args, reads: this.plannedReads(call), actionMs, start,
      tape: (before, after) => { this.tapes.set(call.session, { phase: "before", before, after }); } });
  }

  /** The call is over: none of its plan's answers is left for another. */
  endPlan(session: string): void { this.tapes.delete(session); }

  /** A plan's answer to this read, null when the plan did not get one; undefined to read live. Before the action, a read
   * the plan did not make is never made live: the action has already happened. */
  private taped(session: string, body: Record<string, unknown>): { answer: RelayAnswer | null } | undefined {
    const tape = this.tapes.get(session);
    if (!tape) return undefined;
    const key = JSON.stringify(Object.entries(body).sort());
    const entry = tape[tape.phase].find((one) => !one.used && JSON.stringify(Object.entries(one.body).sort()) === key);
    if (entry) { entry.used = true; return { answer: entry.answer }; }
    return tape.phase === "before" ? { answer: null } : undefined;
  }

  /** The session's status, from its remote engine when it has one. Null as RelayPorts.probe: nothing to read now. */
  private async probe(target: RelayTarget): Promise<Probe | null> {
    const remote = this.remote(target.session);
    const taped = remote ? this.taped(target.session, { action: "stream_status" }) : undefined;
    if (taped) return taped.answer ? { port: 0, connected: taped.answer.success && taped.answer.data?.connected === true, remote } : null;
    if (!remote) {
      const probe = await this.ports.probe(target);
      return probe ? { ...probe, remote: null } : null;
    }
    try {
      const status = await remote.command({ action: "stream_status" }, REMOTE_PROBE_MS);
      this.ports.untrip(target.session);
      return { port: 0, connected: status.success && status.data?.connected === true, remote };
    } catch (error) {
      if (error instanceof RelayTimeout) this.ports.trip(target.session);
      return null;
    }
  }

  recentFrame(session: string): { png: string; format: "jpeg" } | null {
    const image = this.sessions.get(session)?.image;
    if (!image || this.now() - image.at >= FRESH_IMAGE_MS) return null;
    try { return { png: readFileSync(image.path).toString("base64"), format: "jpeg" }; } catch { return null; }
  }

  /** Each read ≤ 1 s, all ≤ budgetMs; a timeout trips the breaker. agent-browser relaunches Chrome for any command outside its launch-free list. */
  private reader(target: RelayTarget, probe: Probe, budgetMs = PASS_MS): RelayRead {
    const deadline = this.now() + budgetMs;
    return async (command) => {
      const taped = probe.remote ? this.taped(target.session, command) : undefined;
      if (taped) { if (taped.answer?.launched) this.ports.noteStarted(target.session); return taped.answer; }
      const left = Math.min(PASS_MS, deadline - this.now());
      if (left <= 0 || this.ports.isTripped(target.session)) return null;
      try {
        const answer = probe.remote ? await probe.remote.command(command, left) : await relay(probe.port, command, { timeoutMs: left });
        if (answer.launched) this.ports.noteStarted(target.session);
        return answer;
      } catch (error) {
        if (error instanceof RelayTimeout) this.ports.trip(target.session);
        return null;
      }
    };
  }

  private target(call: { session: string; spec: SessionSpec }): RelayTarget { return relayTarget(call.spec, call.session); }

  async observePage(call: StepCall, timeoutMs: number): Promise<PageState | null> {
    if (call.stopped() || this.remote(call.session) || this.ports.isTripped(call.session)) return null;
    const target = this.target(call);
    const probe = await this.probe(target);
    if (!probe?.connected || call.stopped()) return null;
    const answer = await this.reader(target, probe, timeoutMs)({ action: "evaluate", script: OBSERVE_PAGE_SCRIPT });
    return answer?.success ? parsePageText(answer.data?.result) : null;
  }

  /** Never throws. */
  async before(call: StepCall): Promise<StepState> {
    const tape = this.tapes.get(call.session);
    if (tape) tape.phase = "before";
    const steps = this.session(call.session);
    steps.image = null;
    const state: StepState = {
      startedAt: this.now(), actionAt: 0, action: ACTIONS.has(call.tool), recorded: call.ctx?.record === true && ACTIONS.has(call.tool),
      aliveBefore: null, noDaemon: false, wasRunning: steps.running, late: null, geometry: null, box: null, target: null, disabled: false, typedOn: null,
    };
    try {
      if (call.stopped()) return state;
      const target = this.target(call);
      const probe = await this.probe(target);
      state.aliveBefore = probe ? probe.connected : (this.ports.isTripped(call.session) ? null : false);
      state.noDaemon = !probe && state.aliveBefore === false;
      if (!probe?.connected || !state.action) return state;
      const read = this.reader(target, probe);
      const transport = probe.remote ? "remote" : "local";
      state.late = await this.health.read(call.session, read, call.ctx?.threadId ?? null, false, call.ctx?.botId, transport);
      await this.health.clear(call.session, read, transport);
      if (ON_TARGET.has(call.tool) && typeof call.args.selector === "string" && call.args.selector) {
        state.disabled = (await read({ action: "isenabled", selector: call.args.selector }))?.data?.enabled === false;
        if (TYPING.has(call.tool)) state.typedOn = parseGeometry((await read({ action: "evaluate", script: PAGE_SCRIPT }))?.data?.result);
      }
      if (!state.recorded) return state;
      state.geometry = parseGeometry((await read({ action: "evaluate", script: GEOMETRY_SCRIPT }))?.data?.result);
      const selector = typeof call.args.selector === "string" ? call.args.selector : "";
      if (selector) {
        const ref = steps.refs.get(selector);
        state.target = { selector: sanitizePageText(selector, 200), ...(ref ? { role: ref.role, name: sanitizePageText(ref.name, 120) } : {}), inFrame: ref?.inFrame ?? false };
        const box = (await read({ action: "boundingbox", selector }))?.data;
        const x = finite(box?.x), y = finite(box?.y), w = finite(box?.width), h = finite(box?.height);
        if (x !== null && y !== null && w !== null && h !== null) state.box = { x, y, w, h };
      } else if (call.tool === "agent_browser_press" && state.geometry?.focus && !state.geometry.focus.frame) {
        state.box = state.geometry.focus.rect;
      }
    } catch {}
    finally { state.actionAt = this.now(); }
    return state;
  }

  /** Never throws; a person who takes the browser meanwhile ends it at the next check. */
  async after(call: StepCall, result: unknown, state: StepState, engineMs = 0, captured?: RefIndex): Promise<{ parts: Array<{ type: "text"; text: string }>; launched: boolean; failed?: true }> {
    const out: { parts: Array<{ type: "text"; text: string }>; launched: boolean; failed?: true } = { parts: [], launched: false };
    const tape = this.tapes.get(call.session);
    if (tape) tape.phase = "after";
    const steps = this.session(call.session);
    const ok = record(result)?.isError !== true;
    const tool = call.tool;
    const halted = (facts: { settleMs?: number } = {}) => state.recorded
      ? this.write(call, state, { ok, imageSkipped: call.alive() ? "person-took-control" : "turn-ended", engineMs, ...facts }) : null;
    try {
      if (ok && (REFS_RESET.has(tool) || (tool === "agent_browser_click" && call.args.newTab === true))) steps.refs.clear();
      if (ok && tool === "agent_browser_screenshot" && call.args.annotate === true) steps.refs.clear();
      if (ok && tool === "agent_browser_close") {
        steps.running = false;
        browserEgress.takeNotice(call.session);
        this.health.forget(call.session);
        this.ports.forget(call.session);
        if (state.recorded) await this.write(call, state, { ok, imageSkipped: "no-browser", engineMs });
        return out;
      }
      if (call.stopped() || !call.alive()) { await halted(); return out; }
      const target = this.target(call);
      const probe = await this.probe(target);
      const aliveAfter = probe ? probe.connected : null;
      const engineStarted = record(engineData(result)?.lifecycle)?.launched === true;
      const startedElsewhere = this.ports.takeStarted(call.session);
      if ((aliveAfter === true && state.aliveBefore === false) || engineStarted || startedElsewhere) {
        await this.started(call, steps, state.wasRunning || startedElsewhere, out);
      }
      if (ok && (tool === "agent_browser_snapshot" || tool === "agent_browser_open")) {
        if (captured) steps.refs = captured;
        else steps.refs.replace(textsOf(result), engineData(result)?.refs);
      }
      if (aliveAfter !== null) steps.running = aliveAfter;
      if (!probe?.connected) {
        if (state.recorded) await this.write(call, state, { ok, imageSkipped: aliveAfter === false ? "no-browser" : "page-not-responding", engineMs });
        return out;
      }
      const recording = state.recorded && ok;
      let pending: FailedRequest[] = [];
      let settleMs = 0;
      if (recording) {
        const settled = await this.settle(target, probe, state.actionAt, () => call.stopped());
        pending = settled.pending;
        settleMs = settled.ms;
        if (!call.stopped()) await this.reader(target, probe, FRAME_WAIT_MS * 2)({ action: "evaluate", script: FRAME_SCRIPT });
        if (call.stopped()) { await halted({ settleMs }); return out; }
      }
      const read = this.reader(target, probe);
      let geometry: Geometry | null = null;
      let failure: string | undefined;
      if (state.recorded) {
        const answer = await read({ action: "evaluate", script: GEOMETRY_SCRIPT });
        geometry = parseGeometry(answer?.data?.result);
        failure = answer?.error;
      }
      const typing = ok && (tool === "agent_browser_fill" || tool === "agent_browser_type") && typeof call.args.text === "string" && call.args.text !== "";
      const pageRead = geometry ? null : read({ action: "evaluate", script: typing ? TYPED_PAGE_SCRIPT : PAGE_SCRIPT });
      const sample = !probe.remote && !state.recorded && ok && tool === "agent_browser_open" ? sampleHealth(read, "local") : undefined;
      const raw = pageRead ? (await pageRead)?.data?.result : null;
      const page = geometry ?? parseGeometry(raw);
      const selector = typeof call.args.selector === "string" ? call.args.selector : "";
      const stayed = state.typedOn !== null && page !== null && page.url === state.typedOn.url && page.loadedAt === state.typedOn.loadedAt;
      const singleLine = typing && !/[\r\n]/u.test(String(call.args.text));
      const held = singleLine && stayed && selector && !state.disabled ? await holdsText(read, selector, String(call.args.text)) : null;
      const missed = !ok || !selector ? null : state.disabled ? disabledTarget(tool) : held === false ? textNotLanded(tool) : null;
      if (missed) {
        out.failed = true;
        out.parts.push({ type: "text", text: missed });
        this.inputLog.record({ who: "bot", reason: state.disabled ? "target_not_actionable" : "typed_not_landed", what: tool, engine: "agent-browser", transport: "tools", session: call.session });
      } else if (singleLine && held === null && (!state.typedOn || !page || stayed) && typedLanded(geometry, raw) === false) {
        this.inputLog.record({ who: "bot", reason: "typed_not_landed", what: tool, engine: "agent-browser", transport: "tools", session: call.session });
      }
      this.health.setPage(call.session, page?.url ?? null, page?.loadedAt ?? null);
      const delta = await this.health.read(call.session, read, call.ctx?.threadId ?? null, state.noDaemon, call.ctx?.botId, probe.remote ? "remote" : "local", sample);
      if (this.ports.takeStarted(call.session)) await this.started(call, steps, true, out);
      const pageHost = this.health.pageHost(call.session);
      const late = state.late ? this.health.visible(call.session, state.late) : null;
      const visible = delta ? this.health.visible(call.session, delta) : null;
      const refused = [late, visible].some((seen) => seen?.requests.some((request) => request.status === 403 && request.type.toLowerCase() === "document"));
      const lines = [
        late ? healthLine(late, [], "late", SETTLE_CAP_MS / 1000, pageHost, call.ctx?.botId) : null,
        visible ? healthLine(visible, recording ? unansweredWorthSaying(pending) : [], state.action ? "after" : "late", SETTLE_CAP_MS / 1000, pageHost, call.ctx?.botId) : null,
        refused && !attachesToChrome(call.spec.env) && this.shellForWantOfChrome() ? SHELL_REFUSED : null,
        browserEgress.takeNotice(call.session),
      ];
      for (const text of lines) if (text) out.parts.push({ type: "text", text });
      if (state.recorded) {
        const step = await this.write(call, state, { ok, engineMs, settleMs, geometry, failure, delta, pending, captureFrom: probe });
        if (step) out.parts.push({ type: "text", text: `Recorded as step ${step}.` });
      }
    } catch {}
    return out;
  }

  private async started(call: StepCall, steps: SessionSteps, news: boolean, out: { parts: Array<{ type: "text"; text: string }>; launched: boolean }): Promise<void> {
    if (out.launched) return;
    out.launched = true;
    steps.refs.clear();
    await call.resize();
    if (news) out.parts.push({ type: "text", text: RELAUNCHED });
  }

  private async settle(target: RelayTarget, probe: Probe, since: number, stopped: () => boolean): Promise<{ pending: FailedRequest[]; ms: number }> {
    const started = this.now();
    const read = this.reader(target, probe, SETTLE_CAP_MS + PASS_MS);
    const site = this.health.pageSite(target.session);
    let pending: FailedRequest[] = [];
    for (let wait = 50; !stopped(); wait = 100) {
      await this.sleep(wait);
      if (stopped()) break;
      const answer = await read({ action: "requests", type: "document,fetch,xhr" });
      const list = Array.isArray(answer?.data?.requests) ? answer.data.requests : null;
      if (!list) break;
      pending = list.flatMap((raw) => {
        const at = finite(record(raw)?.timestamp);
        const request = reduceRequest(raw, site, this.now());
        if (!request?.pending || (at !== null && at < since - 50)) return [];
        return request.type.toLowerCase() === "document" || (request.method !== "GET" && request.firstParty) ? [request] : [];
      });
      if (!pending.length || this.now() - started >= SETTLE_CAP_MS) break;
    }
    return { pending, ms: this.now() - started };
  }

  private async write(call: StepCall, state: StepState, facts: {
    ok: boolean; engineMs: number; imageSkipped?: string; settleMs?: number; geometry?: Geometry | null; failure?: string;
    delta?: HealthDelta | null; pending?: FailedRequest[]; captureFrom?: Probe;
  }): Promise<number | null> {
    const ctx = call.ctx;
    if (!ctx || !this.evidence) return null;
    const steps = this.session(call.session);
    const geometry = facts.geometry ?? null;
    const navigated = Boolean(state.geometry && geometry && state.geometry.url !== geometry.url);
    const ref = state.target?.role !== undefined ? { role: state.target.role, name: state.target.name ?? "" } : undefined;
    const { marker, why } = markerFor(state.box, state.geometry, geometry, { navigated, inFrame: state.target?.inFrame ?? false });
    const here = geometry ? pageKey(geometry.url) : null;
    if (steps.codeUrl !== null && here !== null && here !== steps.codeUrl) steps.codeUntil = 0;
    if (steps.secretPage !== null && here !== null && here !== steps.secretPage) steps.secretPage = null;
    const typed = call.tool === "agent_browser_fill" || call.tool === "agent_browser_type";
    const target = state.target;
    if (typed && here !== null && ((target?.inFrame && SECRET_TARGET.test(`${target.role ?? ""} ${target.name ?? ""}`)) || (geometry?.focus?.frame === "cross" && geometry.focus.secret))) {
      steps.secretPage = here;
    }
    if (!this.evidence.accepts(ctx.threadId)) return null;
    const step = this.evidence.nextStep();
    let imageSkipped = facts.imageSkipped ?? null;
    if (!imageSkipped) {
      if (!geometry || this.ports.isTripped(call.session)) imageSkipped = /dialog/iu.test(facts.failure ?? "") ? "dialog-open" : "page-not-responding";
      else if (geometry.unmasked > 0 || (steps.secretPage !== null && steps.secretPage === here)) imageSkipped = "secret-on-screen";
      else if (steps.codeUntil > this.now()) imageSkipped = "code-recently-typed";
      else if (call.stopped()) imageSkipped = "person-took-control";
      else if (!call.alive()) imageSkipped = "turn-ended";
    }
    let imagePath: string | null = null;
    let captureMs: number | undefined;
    if (!imageSkipped && facts.captureFrom !== undefined) {
      const slot = this.evidence.imageTarget(ctx.threadId, ctx.generation, step);
      if ("skipped" in slot) imageSkipped = slot.skipped;
      else {
        const captureStarted = this.now();
        let taken = false;
        try {
          const from = facts.captureFrom;
          // A remote engine's picture comes back as bytes; the home's own engine writes the file itself.
          if (from.remote) { writeFileSync(slot.path, await from.remote.screenshot(JPEG_QUALITY, SCREENSHOT_MS), { mode: 0o600 }); taken = true; }
          else taken = (await relay(from.port, { action: "screenshot", path: slot.path, format: "jpeg", quality: JPEG_QUALITY }, { timeoutMs: SCREENSHOT_MS, maxBytes: 65_536 })).success;
        } catch (error) { if (error instanceof RelayTimeout) this.ports.trip(call.session); }
        captureMs = this.now() - captureStarted;
        // A person who took the browser while the picture was taken keeps it out.
        if (call.stopped()) { imageSkipped = "person-took-control"; taken = false; }
        if (taken) imagePath = slot.path;
        else {
          try { unlinkSync(slot.path); } catch {}
          imageSkipped ??= "capture-failed";
        }
      }
    }
    const viewport = geometry ? { w: geometry.vw, h: geometry.vh, dpr: geometry.dpr } : null;
    // Null where a read failed: unknown, never "no errors".
    const health = facts.delta === undefined ? (state.late ? { late: state.late, after: null } : null)
      : { late: state.late, after: facts.delta ? { ...facts.delta, pending: facts.pending ?? [] } : null };
    const entry: StepRecord = {
      v: 1, step, at: state.startedAt, botId: ctx.botId, botName: sanitizePageText(ctx.botName, 100),
      threadId: ctx.threadId, generation: ctx.generation, turnId: ctx.turnId(),
      tool: call.tool, kind: call.tool.replace(/^agent_browser_/u, ""),
      action: ctx.label ? sanitizePageText(ctx.label, 200, ctx.botId) : stepLabel(call.tool, call.args, ref, labelFocus(state.geometry?.focus ?? null, geometry?.focus ?? null), ctx.botId),
      ok: facts.ok,
      target: state.target ? { ...state.target, box: state.box } : null,
      page: geometry ? {
        url: sanitizeUrl(geometry.url), title: sanitizePageText(scrubHeldSecrets(geometry.title, ctx.botId), 200, ctx.botId), viewport,
        scrollBefore: state.geometry ? { x: state.geometry.sx, y: state.geometry.sy } : null, scrollAfter: { x: geometry.sx, y: geometry.sy }, navigated,
      } : null,
      marker, markerWhy: why,
      verify: typed && geometry ? {
        focus: geometry.focus ? { role: geometry.focus.role, name: sanitizePageText(geometry.focus.name, 120), editable: geometry.focus.editable, valueLength: geometry.focus.valueLength } : null,
        landed: geometry.focus?.frame === "cross" ? null : Boolean(geometry.focus?.editable && geometry.focus.valueLength > 0),
      } : null,
      health,
      timing: { engineMs: Math.round(facts.engineMs), ...(facts.settleMs !== undefined ? { settleMs: Math.round(facts.settleMs) } : {}), ...(captureMs !== undefined ? { captureMs: Math.round(captureMs) } : {}) },
      image: null, imageSkipped,
    };
    let kept: StepRecord;
    try { kept = await this.evidence.commit(clean(entry), imagePath); }
    catch {
      if (imagePath) { try { unlinkSync(imagePath); } catch {} }
      return null;
    }
    const file = kept.image ? this.evidence.imageFile(ctx.threadId, ctx.generation, kept.image) : null;
    if (file) steps.image = { path: file, at: this.now() };
    return step;
  }

  /** A step with no screenshot, and none for a minute after a one-time code unless the page leaves its address. */
  async signIn(call: { session: string; spec: SessionSpec; ctx?: StepContext }, outcome: { ok: boolean; host?: string; filled?: string[] }): Promise<number | null> {
    const steps = this.session(call.session);
    const ctx = call.ctx;
    if (outcome.ok && outcome.filled?.includes("code")) {
      steps.codeUntil = this.now() + CODE_LATCH_MS;
      steps.codeUrl = null;
      const target = this.target(call);
      const probe = ctx?.record ? await this.probe(target) : null;
      const page = probe?.connected ? parseGeometry((await this.reader(target, probe)({ action: "evaluate", script: PAGE_SCRIPT }))?.data?.result) : null;
      if (page) steps.codeUrl = pageKey(page.url);
    }
    if (!ctx?.record || !this.evidence) return null;
    const what = (outcome.filled ?? []).map((field) => field === "code" ? "one-time code" : field);
    const action = outcome.ok
      ? `Signed in with the saved login for ${sanitizePageText(outcome.host ?? "this site", 120)}${what.length ? ` (${what.join(" and ")})` : ""}`
      : `Could not sign in with a saved login${outcome.host ? ` on ${sanitizePageText(outcome.host, 120)}` : ""}`;
    return this.note(ctx, { tool: "fill_login", action, ok: outcome.ok });
  }

  async note(ctx: StepContext | undefined, fact: { tool: string; action?: string; ok: boolean }): Promise<number | null> {
    if (!ctx?.record || !this.evidence?.accepts(ctx.threadId)) return null;
    const step = this.evidence.nextStep();
    try {
      await this.evidence.commit(clean({
        v: 1, step, at: this.now(), botId: ctx.botId, botName: sanitizePageText(ctx.botName, 100), threadId: ctx.threadId, generation: ctx.generation,
        turnId: ctx.turnId(), tool: fact.tool, kind: fact.tool.replace(/^agent_browser_/u, ""), action: fact.action ?? stepLabel(fact.tool, {}), ok: fact.ok,
        image: null, imageSkipped: "no-screenshot",
      }), null);
      return step;
    } catch { return null; }
  }

  /** While a person holds the browser, what its page reports never reaches a bot or a step. */
  personTook(session: string): void {
    this.health.discardNext(session);
    this.session(session).image = null;
  }

  forget(session: string): void {
    this.sessions.delete(session);
    this.health.forget(session);
    this.ports.forget(session);
  }
}

type SessionSpec = Pick<BrowserSpawnSpec, "command" | "env">;

export const browserEvidence = new BrowserEvidence({ root: join(DATA_DIR, "evidence") });
export const browserSteps = new BrowserSteps({ ports: relayPorts, evidence: browserEvidence });
