/**
 * The browser link: a place's browser tools drive tabs in the person's Chrome through operations MausBot checks, never
 * through raw DevTools commands. One JSON text frame per message, `{ v: 1, t, … }`. Public contract:
 * docs/specs/2026-12-04-mausbot-contracts.md, section 2.
 */
import { isInstallation, type SessionEndCode } from "./session-end.ts";

export const LINK_ENVELOPE = 1;
/** Operation protocol versions this build speaks. */
export const LINK_PROTOCOL = { min: 1, max: 1 } as const;

export const EXTENSION_LINK_PATH = "/api/browser/extension-link";
export const EXTENSION_LINK_TICKET_PATH = "/api/browser/extension-link/ticket";

export const LINK_LIMITS = {
  ticketMs: 60_000,
  /** Open link tickets per session. */
  ticketsPerSession: 2,
  helloMs: 5_000,
  heartbeatMs: 20_000,
  deadMs: 60_000,
  idleDetachMs: 30_000,
  /** How long a place's grants outlive a closed link before they end. */
  linkGoneMs: 60_000,
  uploadMaxBytes: 25 * 1024 * 1024,
  resultMaxBytes: 16 * 1024 * 1024,
  /** Frames from the extension carry screenshots. */
  extensionFrameMaxBytes: 16 * 1024 * 1024,
  /** Frames from the place carry upload bytes, base64. */
  placeFrameMaxBytes: Math.ceil((25 * 1024 * 1024 * 4) / 3) + 1024 * 1024,
  queueDepth: 16,
  tabsPerPlace: 8,
  /** Kept back from the place's budget so it can still report. */
  linkAllowanceMs: 2_000,
  /** fillLogin's values stay on the page this long, and screenshots of that tab are refused meanwhile. */
  secretHoldMs: 60_000,
} as const;

export const LINK_CLOSE = {
  normal: 1000,
  badFrame: 4400,
  unauthenticated: 4401,
  notHere: 4403,
  helloTimeout: 4408,
  replaced: 4409,
  sessionEnded: 4410,
  updateRequired: 4426,
} as const;

/** The `code` of the place's HTTP refusals on the ticket route and the socket, beside contract 3's session end codes. */
export type BrowserLinkHttpCode =
  /** This place never lends the person's Chrome (a team Cloud, a hosted workspace), or not to this session. */
  | "browser_link_not_here"
  /** The socket came from an origin that isn't MausBot's. */
  | "browser_link_origin"
  /** The session, or the ticket, belongs to another copy of MausBot. */
  | "browser_link_wrong_installation"
  /** The ticket is unknown, spent or expired while its session may still be live: get a new one. */
  | "browser_link_ticket"
  /** Tickets go only to MausBot's own bearer session. */
  | "browser_link_bearer"
  | "browser_link_bad_request";

export type ExtensionCapability =
  | "flatChildSessions"
  | "uploadsByInject"
  | "noDownloads"
  | "noEgressGate"
  | "privateNetworkBlock"
  | "fillLogin";

/** `tg_` and 16 base64url characters: the only tab reference a place ever sees. */
export const GRANT_PATTERN = /^tg_[A-Za-z0-9_-]{16}$/;
export const OP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type Readiness = "load" | "domcontentloaded" | "networkidle" | "none";
/** A snapshot ref (`e12`) or a CSS selector, as the driver's `Target`. */
export type LinkTarget = { ref: string } | { selector: string };

export interface OpArgs {
  open: { url: string };
  close: Record<string, never>;
  navigate: { url: string; readiness?: Readiness; timeoutMs?: number };
  back: { readiness?: Readiness; timeoutMs?: number };
  forward: { readiness?: Readiness; timeoutMs?: number };
  reload: { readiness?: Readiness; timeoutMs?: number };
  snapshot: { includeImage?: boolean };
  visibleText: { limit?: number };
  screenshot: { fullPage?: boolean; target?: LinkTarget };
  click: { target: LinkTarget; button?: "left" | "right" | "middle"; clickCount?: number; timeoutMs?: number; followMs?: number };
  hover: { target: LinkTarget; timeoutMs?: number };
  drag: { from: LinkTarget; to: LinkTarget; timeoutMs?: number; followMs?: number };
  fill: { target: LinkTarget; text: string; followMs?: number };
  type: { target?: LinkTarget; text: string; followMs?: number };
  press: { chord: string; followMs?: number };
  select: { target: LinkTarget; values: string[]; followMs?: number };
  check: { target: LinkTarget; checked: boolean; followMs?: number };
  scroll: { target?: LinkTarget; dx: number; dy: number; timeoutMs?: number };
  upload: { target?: LinkTarget; files: Array<{ name: string; mimeType: string; base64: string }> };
  wait: { ms?: number; text?: string; target?: LinkTarget; gone?: boolean; urlIncludes?: string; load?: Readiness; timeoutMs?: number };
  evaluate: Record<string, unknown>;
  answerDialog: { accept: boolean; promptText?: string };
  bringToFront: Record<string, never>;
  status: Record<string, never>;
  readElement: { target: LinkTarget; limit?: number };
  fillLogin: { loginSite: string; hosts: string[]; exact: boolean; username: string; password: string; otp?: string; emailedOtp?: boolean; submit: boolean };
}
export type OpName = keyof OpArgs;
export const OP_NAMES = [
  "open", "close", "navigate", "back", "forward", "reload", "snapshot", "visibleText", "screenshot", "click", "hover", "drag",
  "fill", "type", "press", "select", "check", "scroll", "upload", "wait", "evaluate", "answerDialog", "bringToFront", "status",
  "readElement", "fillLogin",
] as const satisfies readonly OpName[];

/** Ops that only read the page: they still run while the person holds the tab (the place's HOLD_READ_TOOLS). */
export const READ_OPS: ReadonlySet<OpName> = new Set(["status", "snapshot", "screenshot", "visibleText", "readElement"]);

export interface TabInfo { grant: string; url: string; title: string; dialog?: { kind: string; message: string } }

export type RefusalCode =
  | "not-held" | "held-by-person" | "other-place" | "expired-deadline" | "payment" | "consent-page" | "password-field"
  | "otp-field" | "card-field" | "evaluate-refused" | "private-network" | "chrome-page" | "download-refused"
  | "upload-too-large" | "site-mismatch-for-fillLogin" | "debugger-cancelled" | "version-too-old" | "tab-limit" | "busy"
  | "tab-gone" | "link-not-here" | "bad-op" | "secret-on-page";

/** What the bot hears for each refusal. `{limit}` and `{site}` are filled in by `refusalText`. */
export const REFUSAL_TEXT: Record<RefusalCode, string> = {
  "not-held": "That tab isn't yours to use in the person's Chrome. Open a new tab, or ask the person to hand you this one.",
  "held-by-person": "The person is using this tab. Wait until they hand it back, then take a fresh snapshot before acting.",
  "other-place": "A bot from another place is using that tab in the person's Chrome. Use a different tab.",
  "expired-deadline": "That step reached the person's Chrome too late to run safely, so it didn't run. Take a fresh snapshot and try again.",
  payment: "Payments aren't allowed in the person's Chrome. Ask them to pay, then continue.",
  "consent-page": "This page gives an app new access to the person's account. Only the person can allow that. Ask them in chat, then continue.",
  "password-field": "You can't type into a password field in the person's Chrome. Use fill_login, or ask the person to sign in and hand the tab back.",
  "otp-field": "You can't type a one-time code in the person's Chrome. fill_login types the code for you, or ask the person.",
  "card-field": "You can't type card details in the person's Chrome. Ask the person to enter them.",
  "evaluate-refused": "Running scripts isn't allowed in the person's Chrome. Use agent_browser_snapshot or agent_browser_read instead.",
  "private-network": "The person's Chrome doesn't open local or private network addresses for this place. Use your own browser for that address.",
  "chrome-page": "The person's Chrome opens websites only, not browser pages, extension pages, the Chrome Web Store, or files.",
  "download-refused": "Downloads aren't allowed in the person's Chrome. Download the file with your own browser instead.",
  "upload-too-large": "That file is too big to upload in the person's Chrome. The limit is {limit}.",
  "site-mismatch-for-fillLogin": "This tab isn't on {site}'s sign-in page, so the login wasn't filled. Open the site's sign-in page and call fill_login again.",
  "debugger-cancelled": "The person stopped bots from using their Chrome. Ask them in chat before you try again.",
  "version-too-old": "MausBot in the person's Chrome needs an update before bots can use it. Ask them to update it.",
  "tab-limit": "The person's Chrome already has 8 tabs open for bots. Close one first.",
  busy: "The person's Chrome is still working on earlier steps in this tab. Wait for them to finish.",
  "tab-gone": "That tab is no longer available in the person's Chrome. Take a fresh look at your tabs.",
  "link-not-here": "Bots here can't use the person's Chrome.",
  "bad-op": "The person's Chrome couldn't run that step.",
  "secret-on-page": "A saved password was just filled in this tab, so screenshots of it are refused for a minute. Use agent_browser_snapshot instead.",
};

export function refusalText(code: RefusalCode, fill: { limit?: string; site?: string } = {}): string {
  return REFUSAL_TEXT[code].replace("{limit}", fill.limit ?? "25 MB").replace("{site}", fill.site ?? "the login's site");
}

export interface FillLoginResult {
  filled: Array<"username" | "password" | "otp">;
  submitted: boolean;
  url: string;
  title: string;
  /** Why the fill ended before the site signed the person in; absent when it got that far. The place words it for the bot. */
  stopped?: FillLoginStop;
  /** The site's own error line after a refused login, as shown on the page. */
  alert?: string;
  /** Why the place had no emailed code to give, from its `otp-supplied`. */
  miss?: string;
}

export type FillLoginStop =
  /** The page went to another site before anything was filled. */
  | "moved"
  /** No username, password or code box. */
  | "no-fields"
  /** The boxes were found but didn't take the typing. */
  | "not-taken"
  /** The site asked for the same login again: wrong password or code. Nothing was submitted twice. */
  | "rejected"
  /** A CAPTCHA appeared. */
  | "human"
  /** A code box, and no code: no 2FA key with the login, and no emailed code. */
  | "code-needed"
  /** Enter did nothing and the page has no sign-in button. */
  | "no-control"
  /** The fill was asked not to submit. */
  | "not-submitted"
  /** A username step was submitted and no password box followed. */
  | "no-password-box"
  /** The page stopped answering. */
  | "no-answer";

export interface ImageValue {
  mimeType: "image/png" | "image/jpeg";
  base64: string;
  width: number;
  height: number;
  /** The picture's pixels per CSS pixel. */
  scale: number;
  /** What it shows, in CSS pixels. */
  region: { width: number; height: number };
}

/** Where an action's own navigation took the tab, read after `followMs`; null when it didn't navigate. */
export type Navigated = { url: string; title: string } | null;
export interface NavigationValue { url: string; status: number | null; signInPrompt?: { origin: string; realm: string } }
export interface StatusValue {
  url: string;
  title: string;
  loading: boolean;
  dialog: { type: string; message: string; defaultPrompt?: string } | null;
  fileChooser: { multiple: boolean } | null;
  heldByPerson: boolean;
}

/** What a successful op's `value` holds. */
export interface OpValues {
  open: NavigationValue;
  /** `released`: a handed-over tab the bot let go of, left open for the person. */
  close: { closed: boolean; released: boolean };
  navigate: NavigationValue;
  back: NavigationValue;
  forward: NavigationValue;
  reload: NavigationValue;
  snapshot: { url: string; title: string; tree: string; refs: number; frames: number; truncated: boolean; image?: ImageValue };
  visibleText: { text: string };
  screenshot: ImageValue;
  click: { x: number; y: number; dialog: boolean; navigated: Navigated };
  hover: { x: number; y: number };
  drag: { from: { x: number; y: number }; to: { x: number; y: number }; dropped: "html5" | "mouse"; navigated: Navigated };
  fill: { navigated: Navigated };
  type: { navigated: Navigated };
  press: { dialog: boolean; navigated: Navigated };
  select: { selected: string[]; navigated: Navigated };
  check: { checked: boolean; changed: boolean; navigated: Navigated };
  /** The page's scroll position afterwards, and its height. */
  scroll: { x: number; y: number; height: number } | null;
  upload: { files: number };
  wait: Record<string, never>;
  evaluate: never;
  answerDialog: { type: string; message: string };
  bringToFront: Record<string, never>;
  status: StatusValue;
  readElement: { text: string };
  fillLogin: FillLoginResult;
}

// Frames.
interface Envelope<T extends string> { v: typeof LINK_ENVELOPE; t: T }

export interface Hello extends Envelope<"hello"> {
  protocol: { min: number; max: number };
  extensionVersion: string;
  chromeVersion: string;
  installation: string;
  capabilities: ExtensionCapability[];
  /** The desktop's lending registration, from the sign-in through the desktop app, when it lends: a place prefers the
   * Chrome on the computer whose person sent the turn. */
  computerId?: string;
}
export interface Welcome extends Envelope<"welcome"> {
  protocol: number;
  placeVersion: string;
  environmentId: string;
  minExtensionVersion: string;
  heartbeatMs: number;
  limits: { uploadMaxBytes: number; resultMaxBytes: number; queueDepth: number; tabs: number };
  /** This computer: the private-network block doesn't apply. */
  local: boolean;
}
export interface UpdateRequired extends Envelope<"update-required"> { who: "extension" | "place"; minVersion: string; message: string }
export interface Ping extends Envelope<"ping"> { at: number }
export interface Pong extends Envelope<"pong"> { at: number; placeNow: number }
export interface SessionEnded extends Envelope<"session-ended"> { code: SessionEndCode }
export interface ProtocolError extends Envelope<"error"> { code: "bad_frame" | "too_large" | "unknown_type"; message: string }

export interface OpRequest<N extends OpName = OpName> extends Envelope<"op"> {
  opId: string;
  tab: { grant: string } | { new: true };
  botId: string;
  threadId: string;
  op: N;
  args: OpArgs[N];
  /** The place's clock. */
  deadlineAt: number;
  /** What was left of the place's budget when it sent the frame. */
  budgetMs: number;
}
export interface OpCancel extends Envelope<"cancel"> { opId: string }

export type OpResult =
  | (Envelope<"result"> & { opId: string; ok: true; value: unknown; tab?: TabInfo; elapsedMs: number })
  | (Envelope<"result"> & { opId: string; ok: false; refusal: RefusalCode; message: string; elapsedMs: number })
  | (Envelope<"result"> & { opId: string; ok: false; driverError: string; elapsedMs: number });

/** fillLogin's emailed code arrives after the password step: the extension asks the place for it mid-operation. */
export interface OtpNeeded extends Envelope<"otp-needed"> { opId: string }
export interface OtpSupplied extends Envelope<"otp-supplied"> { opId: string; otp: string | null; miss?: string }

export type TabEndReason = "closed" | "moved-out-of-group" | "debugger-cancelled" | "revoked" | "link-closed";
export type TabEvent =
  | (Envelope<"event"> & { event: "tab.granted"; grant: string; botId: string; via: "handover" | "open"; url: string; title: string })
  | (Envelope<"event"> & { event: "tab.navigated"; grant: string; url: string; title: string })
  | (Envelope<"event"> & { event: "tab.held"; grant: string })
  | (Envelope<"event"> & { event: "tab.handed-back"; grant: string })
  | (Envelope<"event"> & { event: "tab.ended"; grant: string; reason: TabEndReason })
  /** The page started a download the guard couldn't stop (`a[download]`): the bot is stopped and the person told. */
  | (Envelope<"event"> & { event: "tab.download"; grant: string; url: string });

export type ExtensionFrame = Hello | Ping | OpResult | TabEvent | OtpNeeded | ProtocolError;
export type PlaceFrame = Welcome | UpdateRequired | Pong | OpRequest | OpCancel | SessionEnded | OtpSupplied | ProtocolError;

export const frame = <F extends ExtensionFrame | PlaceFrame>(body: Omit<F, "v">): F => ({ v: LINK_ENVELOPE, ...body }) as F;

// Validation. Every frame from the other side is untrusted.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = 8_192): value is string => typeof value === "string" && value.length <= max;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const isTarget = (value: unknown): value is LinkTarget =>
  isObject(value) && ((isText(value.ref, 64) && value.selector === undefined) || (isText(value.selector, 4_096) && value.ref === undefined));
const isReadiness = (value: unknown) => value === "load" || value === "domcontentloaded" || value === "networkidle" || value === "none";
const isTimeout = (value: unknown) => optional(value, (n) => isCount(n) && (n as number) <= 600_000);
const isFollow = isTimeout;

const ARGS: { [N in OpName]: (args: Record<string, unknown>) => boolean } = {
  open: (a) => isText(a.url),
  close: () => true,
  navigate: (a) => isText(a.url) && optional(a.readiness, isReadiness) && isTimeout(a.timeoutMs),
  back: (a) => optional(a.readiness, isReadiness) && isTimeout(a.timeoutMs),
  forward: (a) => optional(a.readiness, isReadiness) && isTimeout(a.timeoutMs),
  reload: (a) => optional(a.readiness, isReadiness) && isTimeout(a.timeoutMs),
  snapshot: (a) => optional(a.includeImage, (b) => typeof b === "boolean"),
  visibleText: (a) => optional(a.limit, isCount),
  screenshot: (a) => optional(a.fullPage, (b) => typeof b === "boolean") && optional(a.target, isTarget),
  click: (a) => isTarget(a.target) && optional(a.button, (b) => b === "left" || b === "right" || b === "middle")
    && optional(a.clickCount, (n) => isCount(n) && (n as number) <= 3) && isTimeout(a.timeoutMs) && isFollow(a.followMs),
  hover: (a) => isTarget(a.target) && isTimeout(a.timeoutMs),
  drag: (a) => isTarget(a.from) && isTarget(a.to) && isTimeout(a.timeoutMs) && isFollow(a.followMs),
  fill: (a) => isTarget(a.target) && isText(a.text, 100_000) && isFollow(a.followMs),
  type: (a) => optional(a.target, isTarget) && isText(a.text, 100_000) && isFollow(a.followMs),
  press: (a) => isText(a.chord, 64) && isFollow(a.followMs),
  select: (a) => isTarget(a.target) && Array.isArray(a.values) && a.values.length <= 100 && a.values.every((v) => isText(v, 1_024)) && isFollow(a.followMs),
  check: (a) => isTarget(a.target) && typeof a.checked === "boolean" && isFollow(a.followMs),
  scroll: (a) => optional(a.target, isTarget) && typeof a.dx === "number" && typeof a.dy === "number" && Number.isFinite(a.dx) && Number.isFinite(a.dy) && isTimeout(a.timeoutMs),
  upload: (a) => optional(a.target, isTarget) && Array.isArray(a.files) && a.files.length >= 1 && a.files.length <= 20
    && a.files.every((f) => isObject(f) && isText(f.name, 255) && isText(f.mimeType, 255) && typeof f.base64 === "string"),
  wait: (a) => optional(a.ms, isCount) && optional(a.text, (t) => isText(t, 1_024)) && optional(a.target, isTarget) && optional(a.gone, (b) => typeof b === "boolean")
    && optional(a.urlIncludes, (t) => isText(t, 2_048)) && optional(a.load, isReadiness) && isTimeout(a.timeoutMs),
  evaluate: () => true,
  answerDialog: (a) => typeof a.accept === "boolean" && optional(a.promptText, (t) => isText(t, 10_000)),
  bringToFront: () => true,
  status: () => true,
  readElement: (a) => isTarget(a.target) && optional(a.limit, isCount),
  fillLogin: (a) => isText(a.loginSite, 2_048) && Array.isArray(a.hosts) && a.hosts.length <= 50 && a.hosts.every((h) => isText(h, 255))
    && typeof a.exact === "boolean" && isText(a.username, 1_024) && isText(a.password, 1_024) && optional(a.otp, (t) => isText(t, 32))
    && optional(a.emailedOtp, (b) => typeof b === "boolean") && typeof a.submit === "boolean",
};

const isOpName = (value: unknown): value is OpName => typeof value === "string" && (OP_NAMES as readonly string[]).includes(value);

/** An op whose name is known but whose arguments are malformed: answered `bad-op`, never run. */
export type ReadOp = { ok: true; request: OpRequest } | { ok: false; opId: string | null };

export function readOp(value: Record<string, unknown>): ReadOp {
  const opId = isText(value.opId, 64) && OP_ID_PATTERN.test(value.opId) ? value.opId : null;
  const tab = value.tab;
  const tabOk = isObject(tab) && ((typeof tab.grant === "string" && GRANT_PATTERN.test(tab.grant) && tab.new === undefined) || (tab.new === true && tab.grant === undefined));
  if (!opId || !tabOk || !isText(value.botId, 128) || !isText(value.threadId, 128) || !isOpName(value.op) || !isObject(value.args)
    || !isCount(value.deadlineAt) || !isCount(value.budgetMs)) return { ok: false, opId };
  if ((tab as { new?: true }).new && value.op !== "open") return { ok: false, opId };
  if (!ARGS[value.op](value.args)) return { ok: false, opId };
  return { ok: true, request: value as unknown as OpRequest };
}

/** Parses one frame from the place, or null for anything malformed. An `op` with bad arguments is returned as-is for `readOp`. */
export function readPlaceFrame(text: string): PlaceFrame | null {
  if (text.length > LINK_LIMITS.placeFrameMaxBytes) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!isObject(value) || value.v !== LINK_ENVELOPE) return null;
  switch (value.t) {
    case "welcome":
      return Number.isSafeInteger(value.protocol) && isText(value.placeVersion, 64) && isText(value.environmentId, 128) && isText(value.minExtensionVersion, 64)
        && isCount(value.heartbeatMs) && isObject(value.limits) && typeof value.local === "boolean" ? value as unknown as Welcome : null;
    case "update-required":
      return (value.who === "extension" || value.who === "place") && isText(value.minVersion, 64) && isText(value.message, 1_000) ? value as unknown as UpdateRequired : null;
    case "pong": return isCount(value.at) && isCount(value.placeNow) ? value as unknown as Pong : null;
    case "op": return value as unknown as OpRequest;
    case "cancel": return isText(value.opId, 64) ? value as unknown as OpCancel : null;
    case "session-ended": return isText(value.code, 64) ? value as unknown as SessionEnded : null;
    case "otp-supplied": return isText(value.opId, 64) && (value.otp === null || isText(value.otp, 32)) && optional(value.miss, (m) => isText(m, 1_000)) ? value as unknown as OtpSupplied : null;
    case "error": return isText(value.message, 1_000) ? value as unknown as ProtocolError : null;
    default: return null;
  }
}

const REFUSALS = new Set(Object.keys(REFUSAL_TEXT));
const TAB_EVENTS = new Set(["tab.granted", "tab.navigated", "tab.held", "tab.handed-back", "tab.ended", "tab.download"]);

/** Parses one frame from the extension, or null for anything malformed. */
export function readExtensionFrame(text: string): ExtensionFrame | null {
  if (text.length > LINK_LIMITS.extensionFrameMaxBytes) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!isObject(value) || value.v !== LINK_ENVELOPE) return null;
  switch (value.t) {
    case "hello":
      return isObject(value.protocol) && Number.isSafeInteger(value.protocol.min) && Number.isSafeInteger(value.protocol.max) && isText(value.extensionVersion, 64)
        && isText(value.chromeVersion, 64) && isInstallation(value.installation) && Array.isArray(value.capabilities) && value.capabilities.every((c) => isText(c, 64))
        && optional(value.computerId, (c) => isText(c, 128))
        ? value as unknown as Hello : null;
    case "ping": return isCount(value.at) ? value as unknown as Ping : null;
    case "result":
      if (!isText(value.opId, 64) || !isCount(value.elapsedMs) || typeof value.ok !== "boolean") return null;
      if (value.ok) return value as unknown as OpResult;
      if (typeof value.refusal === "string") return REFUSALS.has(value.refusal) && isText(value.message, 2_000) ? value as unknown as OpResult : null;
      return isText(value.driverError, 8_192) ? value as unknown as OpResult : null;
    case "event":
      return typeof value.event === "string" && TAB_EVENTS.has(value.event) && typeof value.grant === "string" && GRANT_PATTERN.test(value.grant) ? value as unknown as TabEvent : null;
    case "otp-needed": return isText(value.opId, 64) ? value as unknown as OtpNeeded : null;
    case "error": return isText(value.message, 1_000) ? value as unknown as ProtocolError : null;
    default: return null;
  }
}

/** The highest version both ranges hold, or null when they don't overlap. */
export function agreedProtocol(a: { min: number; max: number }, b: { min: number; max: number }): number | null {
  const high = Math.min(a.max, b.max);
  return high >= Math.max(a.min, b.min) ? high : null;
}

/** Dotted version compare: negative when a is older than b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0), pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * When the extension must give up on an op: the earlier of its relative budget on the extension's monotonic clock and
 * the place's absolute deadline mapped through the last measured clock offset. Clock error can only make it stricter.
 */
export function opDeadline(input: { receivedMono: number; budgetMs: number; deadlineAt: number; nowWall: number; nowMono: number; offsetMs: number | null }): number {
  const relative = input.receivedMono + input.budgetMs;
  if (input.offsetMs === null) return relative;
  const absoluteInMono = input.nowMono + (input.deadlineAt - input.offsetMs - input.nowWall);
  return Math.min(relative, absoluteInMono);
}

/** The place's clock minus the extension's, from one ping and its pong. */
export const clockOffset = (sentAt: number, receivedAt: number, placeNow: number) => placeNow - (sentAt + (receivedAt - sentAt) / 2);
