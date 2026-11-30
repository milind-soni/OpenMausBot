// What a person demonstrated in the browser, as steps a burger can learn from: clicks, fills, selects and the pages
// they moved through. Screen frames stay in the trace for the viewer but never become workflow steps. Everything that
// crosses this boundary is normalized, deduped, capped and scrubbed of secrets before it is stored or drafted.
import { mask, redactSecretsInText } from "../redact.ts";
import type { RunMessage } from "./layers.ts";

export const RECORDED_VERSION = 1;
/** A long demonstration is cut here. Screen frames are dropped first, then the newest steps. */
export const RECORDED_MAX_EVENTS = 2_000;
export const RECORDED_MAX_FRAMES = 20;
/** The whole stored trace, header included, unless a caller sets another cap. */
export const RECORDED_MAX_BYTES = 2_000_000;

const MAX_URL = 2_048;
const MAX_VALUE = 4_000;
const MAX_SELECTOR = 2_048;
const MAX_NAME = 200;
const MAX_INTENT = 4_000;
const FRAME_GAP_MS = 500;

export type RecordedEventKind = "click" | "fill" | "select" | "navigation" | "screen-frame";

interface RecordedAt {
  /** Milliseconds on the recorder's clock; later events sort after earlier ones. */
  at: number;
}

export interface RecordedClick extends RecordedAt {
  kind: "click";
  selector?: string;
  role?: string;
  /** The element's accessible or visible name, for the AI step's words. */
  name?: string;
  url?: string;
}

export interface RecordedFill extends RecordedAt {
  kind: "fill";
  selector?: string;
  /** The input's type, name, label and autocomplete joined: enough to recognize a secret field. */
  field?: string;
  value: string;
  /** The field is a password, one-time code or another secret: value is masked. */
  secret?: boolean;
  url?: string;
}

export interface RecordedSelect extends RecordedAt {
  kind: "select";
  selector?: string;
  field?: string;
  values: string[];
  secret?: boolean;
  url?: string;
}

export interface RecordedNavigation extends RecordedAt {
  kind: "navigation";
  url: string;
}

export interface RecordedScreenFrame extends RecordedAt {
  kind: "screen-frame";
  mediaType?: "image/jpeg" | "image/png";
  width?: number;
  height?: number;
  /** Base64 image data. Optional: a caller may keep only the timing and size. */
  data?: string;
}

export type RecordedEvent = RecordedClick | RecordedFill | RecordedSelect | RecordedNavigation | RecordedScreenFrame;

export interface RecordedTrace {
  version: typeof RECORDED_VERSION;
  botId?: string;
  threadId?: string;
  /** What the person asked for, if they said it; the draft's ask when present. */
  intent?: string;
  startedAt: number;
  endedAt?: number;
  /** Some events were dropped to fit the caps. */
  truncated?: boolean;
  events: RecordedEvent[];
}

export interface NormalizeOptions {
  /** Keep events from passkey and one-time-code pages. Off by default. */
  includeSensitive?: boolean;
  maxEvents?: number;
  maxFrames?: number;
  maxBytes?: number;
}

const FIELD_SECRET =
  /(password|passwd|passcode|passkey|one[-_. ]?time|verification[-_. ]?code|recovery[-_. ]?code|security[-_. ]?code|authenticator|\botp\b|\bmfa\b|\b2fa\b|\bpin\b|\bcvv\b|\bcvc\b|card[-_. ]?(?:number|security)|social[-_. ]?security|\bssn\b|api[-_. ]?key|private[-_. ]?key|secret|token)/i;
const SENSITIVE_PAGE =
  /(passkey|webauthn|authenticator|\/otp(?:[/?#]|$)|\/mfa(?:[/?#]|$)|\/2fa(?:[/?#]|$)|one[-_.]?time|verification[-_.]?code|recovery[-_.]?code)/i;

/** A field whose value must never be stored or replayed: password, one-time code, card, key. */
export function isSecretField(...hints: Array<string | null | undefined>): boolean {
  return FIELD_SECRET.test(hints.filter(Boolean).join(" "));
}

/** A page a demonstration should not record at all: passkey, one-time code, authenticator. */
export function isSensitivePage(url: string | undefined): boolean {
  return Boolean(url) && SENSITIVE_PAGE.test(url!);
}

export function isObservationOnly(event: RecordedEvent): boolean {
  return event.kind === "screen-frame";
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined);
const clampText = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function textOf(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? clampText(trimmed, max) : undefined;
}

function fieldsOf(raw: Record<string, unknown>): { field?: string; hints: string } {
  const field = textOf(raw.field ?? raw.hints, MAX_NAME);
  const parts = [field, textOf(raw.type, 40), textOf(raw.autocomplete, 80), textOf(raw.label, MAX_NAME)];
  return { field, hints: parts.filter(Boolean).join(" ") };
}

function readEvent(raw: unknown, index: number, fallbackAt: number): RecordedEvent | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind ?? raw.type;
  const at = finite(raw.at) ?? fallbackAt + index;
  const url = textOf(raw.url, MAX_URL);
  const selector = textOf(raw.selector, MAX_SELECTOR);
  if (kind === "navigation") {
    return url ? { kind, at, url } : null;
  }
  if (kind === "screen-frame") {
    const width = finite(raw.width);
    const height = finite(raw.height);
    const mediaType = raw.mediaType === "image/png" ? "image/png" : raw.mediaType === "image/jpeg" ? "image/jpeg" : undefined;
    const data = typeof raw.data === "string" ? raw.data : undefined;
    return { kind, at, ...(mediaType ? { mediaType } : {}), ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...(data ? { data } : {}) };
  }
  if (kind === "click") {
    const role = textOf(raw.role, 40);
    const name = textOf(raw.name ?? raw.text, MAX_NAME);
    if (!selector && !name) return null;
    return { kind, at, ...(selector ? { selector } : {}), ...(role ? { role } : {}), ...(name ? { name } : {}), ...(url ? { url } : {}) };
  }
  if (kind === "fill") {
    const { field, hints } = fieldsOf(raw);
    const value = typeof raw.value === "string" ? raw.value : raw.value === undefined || raw.value === null ? "" : String(raw.value);
    if (!selector && !field) return null;
    return { kind, at, ...(selector ? { selector } : {}), ...(field ? { field } : {}), value: clampText(value, MAX_VALUE), ...(isSecretField(hints) ? { secret: true } : {}), ...(url ? { url } : {}) };
  }
  if (kind === "select") {
    const { field, hints } = fieldsOf(raw);
    const values = (Array.isArray(raw.values) ? raw.values : typeof raw.value === "string" ? [raw.value] : [])
      .filter((value): value is string => typeof value === "string")
      .slice(0, 100)
      .map((value) => clampText(value, MAX_VALUE));
    if (!values.length || (!selector && !field)) return null;
    return { kind, at, ...(selector ? { selector } : {}), ...(field ? { field } : {}), values, ...(isSecretField(hints) ? { secret: true } : {}), ...(url ? { url } : {}) };
  }
  return null;
}

function redactEvent(event: RecordedEvent): RecordedEvent | null {
  switch (event.kind) {
    case "click":
      return {
        ...event,
        ...(event.selector ? { selector: redactSecretsInText(event.selector) } : {}),
        ...(event.name ? { name: redactSecretsInText(event.name) } : {}),
        ...(event.url ? { url: redactSecretsInText(event.url) } : {}),
      };
    case "fill": {
      const secret = event.secret === true || isSecretField(event.field, event.selector);
      const value = secret ? (event.value ? mask(event.value) : "") : redactSecretsInText(event.value);
      return { ...event, value: clampText(value, MAX_VALUE), ...(secret ? { secret: true } : {}) };
    }
    case "select": {
      const secret = event.secret === true || isSecretField(event.field, event.selector);
      return { ...event, values: event.values.map((value) => (secret && value ? mask(value) : redactSecretsInText(value))) };
    }
    case "navigation":
      return { ...event, url: redactSecretsInText(event.url) };
    default:
      return event;
  }
}

const signature = (event: RecordedEvent): string => {
  switch (event.kind) {
    case "click": return `click:${event.selector ?? event.name ?? ""}`;
    case "fill": return `fill:${event.selector ?? event.field ?? ""}:${event.value}`;
    case "select": return `select:${event.selector ?? event.field ?? ""}:${event.values.join("\u0000")}`;
    case "navigation": return `navigation:${event.url}`;
    case "screen-frame": return `screen-frame:${event.at}`;
  }
};

/** Observation-only events collapse; a repeated action right after itself is one action. */
export function dedupeEvents(events: readonly RecordedEvent[]): RecordedEvent[] {
  const out: RecordedEvent[] = [];
  let lastFrameAt = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    const previous = out[out.length - 1];
    if (event.kind === "screen-frame") {
      if (previous?.kind === "screen-frame") {
        out[out.length - 1] = event;
        lastFrameAt = event.at;
        continue;
      }
      if (event.at - lastFrameAt < FRAME_GAP_MS) continue;
      lastFrameAt = event.at;
      out.push(event);
      continue;
    }
    if (previous && signature(previous) === signature(event)) continue;
    out.push(event);
  }
  return out;
}

const encoder = new TextEncoder();
const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

function capEvents(events: readonly RecordedEvent[], maxEvents: number, maxFrames: number): { events: RecordedEvent[]; truncated: boolean } {
  const frames = events.filter((event) => event.kind === "screen-frame").slice(-maxFrames);
  const actions = events.filter((event) => event.kind !== "screen-frame");
  let truncated = frames.length < events.filter((event) => event.kind === "screen-frame").length;
  let kept = actions;
  if (kept.length > maxEvents) {
    kept = kept.slice(0, maxEvents);
    truncated = true;
  }
  return { events: [...kept, ...frames].sort((a, b) => a.at - b.at), truncated };
}

function capBytes(events: readonly RecordedEvent[], maxBytes: number): { events: RecordedEvent[]; truncated: boolean } {
  let list = [...events];
  let total = list.reduce((sum, event) => sum + bytesOf(event) + 1, 0);
  let truncated = false;
  while (total > maxBytes) {
    const frame = list.findLastIndex((event) => event.kind === "screen-frame");
    if (frame >= 0) {
      total -= bytesOf(list[frame]) + 1;
      list.splice(frame, 1);
      truncated = true;
      continue;
    }
    if (list.length <= 1) break;
    total -= bytesOf(list[list.length - 1]) + 1;
    list = list.slice(0, -1);
    truncated = true;
  }
  return { events: list, truncated };
}

/** Anything a recorder sends, made safe to store: unknown shapes are dropped, secrets masked, and the caps enforced. */
export function normalizeTrace(input: unknown, options: NormalizeOptions = {}): RecordedTrace {
  const source = Array.isArray(input) ? { events: input } : isRecord(input) ? input : {};
  const rawEvents = Array.isArray(source.events) ? source.events : [];
  const maxEvents = Math.max(1, options.maxEvents ?? RECORDED_MAX_EVENTS);
  const maxFrames = Math.max(0, options.maxFrames ?? RECORDED_MAX_FRAMES);
  const fallbackAt = finite(source.startedAt) ?? 0;
  const parsed: RecordedEvent[] = [];
  for (let index = 0; index < rawEvents.length; index += 1) {
    const event = readEvent(rawEvents[index], index, fallbackAt);
    if (!event) continue;
    const redacted = redactEvent(event);
    if (!redacted) continue;
    const url = "url" in redacted ? redacted.url : undefined;
    if (!options.includeSensitive && url && isSensitivePage(url)) continue;
    parsed.push(redacted);
  }
  parsed.sort((a, b) => a.at - b.at);
  const deduped = dedupeEvents(parsed);
  const capped = capEvents(deduped, maxEvents, maxFrames);
  const byBytes = capBytes(capped.events, Math.max(1, options.maxBytes ?? RECORDED_MAX_BYTES));
  const events = byBytes.events;
  const times = events.map((event) => event.at);
  const startedAt = finite(source.startedAt) ?? (times.length ? Math.min(...times) : 0);
  const endedAt = finite(source.endedAt) ?? (times.length ? Math.max(...times) : undefined);
  const intent = textOf(source.intent, MAX_INTENT);
  const botId = textOf(source.botId, 100);
  const threadId = textOf(source.threadId, 200);
  return {
    version: RECORDED_VERSION,
    ...(botId ? { botId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(intent ? { intent: redactSecretsInText(intent) } : {}),
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(capped.truncated || byBytes.truncated ? { truncated: true } : {}),
    events,
  };
}

export interface TraceToRunOptions {
  /** The person's request, when the trace has no intent. */
  ask?: string;
  /** A prefix for message ids so one conversation's recorded messages never collide with another's. */
  idPrefix?: string;
}

const DEFAULT_ASK = "Do what I demonstrated in the browser.";

function toolFor(kind: RecordedEvent["kind"]): string | null {
  switch (kind) {
    case "click": return "mcp__browser__agent_browser_click";
    case "fill": return "mcp__browser__agent_browser_fill";
    case "select": return "mcp__browser__agent_browser_select";
    case "navigation": return "mcp__browser__agent_browser_navigate";
    case "screen-frame": return null;
  }
}

function argsFor(event: RecordedEvent): Record<string, unknown> | null {
  switch (event.kind) {
    case "click": return event.selector ? { selector: event.selector } : null;
    case "fill": return event.selector ? { selector: event.selector, text: event.value } : null;
    case "select": return event.selector ? { selector: event.selector, values: event.values } : null;
    case "navigation": return { url: event.url };
    case "screen-frame": return null;
  }
}

/** A trace as the run messages draftWorkflow reads: one text ask, then one browser activity per real step. */
export function traceToRunMessages(trace: RecordedTrace, options: TraceToRunOptions = {}): RunMessage[] {
  const ask = (options.ask ?? trace.intent ?? DEFAULT_ASK).replace(/\s+/g, " ").trim().slice(0, MAX_INTENT) || DEFAULT_ASK;
  const prefix = options.idPrefix ?? "recording";
  const messages: RunMessage[] = [{ id: `${prefix}-ask`, role: "user", kind: "text", text: ask }];
  let count = 0;
  for (const event of trace.events) {
    const args = argsFor(event);
    const name = toolFor(event.kind);
    if (!args || !name) continue;
    count += 1;
    messages.push({
      id: `${prefix}-${count}`,
      role: "bot",
      kind: "activity",
      tool: { name, ok: true, input: JSON.stringify(args), output: "Recorded from the person's demonstration." },
    });
  }
  return messages;
}
