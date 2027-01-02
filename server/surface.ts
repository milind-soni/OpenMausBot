import type { Surface } from "../shared/wire.ts";
import { canWorkOnCloud, type CloudEngine } from "../shared/cloud-computer.ts";
import { canUseMcpServer } from "../shared/tool-scope.ts";
import { placeRowText, type PlaceRow, type PlaceSource } from "../shared/place-view.ts";
import { PLAIN_WORDS } from "./local-computer-guidance.ts";
import { theirComputer, type LentPlatform } from "./lent-computers.ts";
export type { Surface, PlaceSource };

/** The bot's "Works on" setting; undefined = Auto. */
export type Destination = Surface | "off" | undefined;

export type ComputerWant = "cloud" | "vm" | "local" | "off" | undefined;

export interface MountedSurfaces {
  computer: Surface | null;
  browser: boolean;
}

export interface SurfacePlan {
  computer: ComputerWant;
  browser: boolean;
  pinned: Surface | null;
  note: string;
  /** A bot opened this thread, so no person watches its Screen panel: a missing place is reported to that bot. */
  botOpened?: true;
}

const SURFACES: ReadonlySet<string> = new Set(["cloud", "vm", "local", "browser"]);

export function parseSurface(value: unknown): Surface | undefined {
  // SAFETY: the set membership check is the narrowing; only the four literals pass.
  return typeof value === "string" && SURFACES.has(value) ? (value as Surface) : undefined;
}

export function surfaceOfComputerKind(kind: "box" | "vps" | "vm" | "local" | null): Surface | null {
  if (kind === "box" || kind === "vps") return "cloud";
  return kind;
}

const NO_BROWSER_NOTE =
  " This bot is set to work in the built-in browser, but the built-in browser is switched off in App Settings, so you have no browser and no computer this turn — say so instead of guessing.";

const OFF_NOTE =
  " This bot's \"Works on\" setting is Off, so no computer and no built-in browser are mounted this turn: you cannot open a page, click, or type on any screen. If the user asks for something that needs one, tell them Works on is Off in this bot's settings — never claim you are opening a browser you do not have.";

/** Why a bot whose browser is switched on has none to open, and what the person can do; "" once it can open one. */
export function browserMissingNote(
  engine: { kind: "engine" | "unavailable"; reason?: string; installable?: boolean; installing?: boolean },
  profileReady?: boolean,
  agentStatus?: () => { kind: "ready" | "unavailable"; reason?: string; installable?: boolean },
): string {
  if (profileReady) return "";
  if (profileReady === false && engine.kind === "engine" && agentStatus) {
    const status = agentStatus();
    if (status.kind === "unavailable") return browserMissingNote({ ...status, kind: "unavailable", installing: engine.installing });
  }
  if (engine.installing) return " Your built-in browser is still being installed: when a task needs it, say so first in one short line and ask the person to try again in a minute.";
  if (engine.kind === "engine") return "";
  return engine.installable
    ? " Your built-in browser is not installed. If a task needs it, first tell the person: Bot's screen → Browser → “Install the browser”."
    : ` Your built-in browser is not available here (${(engine.reason ?? "no build for this computer").replace(/[\s.]+$/, "")}): when a task needs it, first tell the person so in one short line.`;
}

export function computerSkippedNote(cause: string): string {
  const why = cause.trim().replace(/[\s.]+$/, "");
  return ` This turn answers a Team incidents report and your computer could not be prepared for it (${why}), so no computer is mounted: you cannot open, click or check anything on it this turn. Act through your teammates, or tell the person what only they can fix — never claim to have checked that computer yourself.`;
}

/** One computer per turn, with the built-in browser beside it whenever the browser is on, so one task can use a website
 * and a desktop app at once. A person's pin beats the bot's default (only Off overrides it), an Auto pin yields to a Works on change, and a pin the turn cannot honour is reported, never swapped. */
export function resolveSurface(input: {
  destination: Destination;
  pinnedSurface?: Surface | null;
  browserOn: boolean;
  botOpened?: boolean;
}): SurfacePlan {
  const plan = placeOf(input);
  return input.botOpened ? { ...plan, botOpened: true } : plan;
}

function placeOf(input: { destination: Destination; pinnedSurface?: Surface | null; browserOn: boolean }): SurfacePlan {
  const { destination, browserOn } = input;
  if (destination === "off") {
    return { computer: "off", browser: false, pinned: null, note: OFF_NOTE };
  }
  const pin = input.pinnedSurface ?? null;
  if (pin === "browser") {
    if (browserOn) return { computer: "off", browser: true, pinned: "browser", note: "" };
    // A missing browser is not permission to act on the host instead.
    return { computer: "off", browser: false, pinned: pin,
      note: " This conversation is pinned to the built-in browser, but its tools are unavailable this turn. No computer is mounted instead. Do not claim to have used it; a different place must be selected before acting there." };
  }
  if (pin) return { computer: pin, browser: browserOn, pinned: pin, note: "" };
  if (destination === "browser") {
    return browserOn
      ? { computer: "off", browser: true, pinned: null, note: "" }
      : { computer: "off", browser: false, pinned: null, note: NO_BROWSER_NOTE };
  }
  if (destination !== undefined) {
    return { computer: destination, browser: browserOn, pinned: null, note: "" };
  }
  return { computer: undefined, browser: browserOn, pinned: null, note: "" };
}

/** On Auto, work handed over by another bot runs on the receiving bot's own cloud computer when it has one (asleep or awake): the handoff cannot pick a place itself. Auto still never creates one; Works on, a pin, a person's turn and a consult keep their usual place. */
/** Work another bot handed over: a child node (a person's own root also runs as "work" when it resumes), never a consult. */
export function isHandedWork(node: { parentId?: string; mode: string } | undefined): boolean {
  return Boolean(node?.parentId && node.mode !== "consult");
}

export function handoffUsesOwnCloud(input: { plan: Pick<SurfacePlan, "computer">; handoffWork: boolean; ownCloudState: string | null | undefined }): boolean {
  return input.handoffWork && input.plan.computer === undefined && Boolean(input.ownCloudState);
}

/** Best effort: an unreachable Boat service counts as no cloud computer after `ms`, so a handoff still starts promptly.
 * `unavailable` marks a failed or slow lookup, which is not a confirmed "no cloud computer". */
export function ownCloudStateWithin(status: Promise<{ box?: { state?: string | null } | null }>, ms = 3_000): Promise<{ state: string | null | undefined; unavailable: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unavailable = { state: undefined, unavailable: true };
  return Promise.race([
    status.then((result) => ({ state: result.box?.state, unavailable: false }), () => unavailable),
    new Promise<typeof unavailable>((resolve) => { timer = setTimeout(() => resolve(unavailable), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Opens the built-in browser for a turn. Beside a computer it is extra: a browser that fails to open is left out and
 * the turn goes on with the computer alone, never failed. Where the browser is the only place, its failure stands. */
export async function openBrowserBeside<T>(open: () => Promise<T | null>, computer: Surface | null, skipped: (error: unknown) => void): Promise<T | null> {
  try {
    return await open();
  } catch (error) {
    if (!computer) throw error;
    skipped(error);
    return null;
  }
}

export function browserIsThePlace(plan: SurfacePlan): boolean {
  return plan.computer === "off" && plan.browser;
}

/** The conversation's pin as a person chose it: a pin a turn made on its own (auto) is none. */
export function chosenPin(task: { surface?: Surface; surfaceSource?: "user" | "auto" } | undefined): Surface | null | undefined {
  return task?.surfaceSource === "auto" ? null : task?.surface;
}

/** Where a turn's pinned place came from. A pin a turn made on its own to the place Works on already names is Works on:
 * the person chose that place, so it is never asked for again (only a turn on Auto asks before using this computer). */
export function pinSource(pinned: Surface, task: { surfaceSource?: "user" | "auto" } | undefined, destination: Destination): PlaceSource {
  if (task?.surfaceSource !== "auto") return "pin";
  return pinned === destination ? "works-on" : "auto-pin";
}

export function cloudPlaceRefusal(engine: CloudEngine & { name: string }, source: PlaceSource, bot: string): PlaceUnavailableError | null {
  if (canWorkOnCloud(engine)) return null;
  return placeUnavailable("cloud", { state: "cc-cannot", params: { bot, model: engine.name }, source });
}

export function computerToolsRefusal(toolScope: unknown, source: PlaceSource, bot: string): PlaceUnavailableError | null {
  if (canUseMcpServer(toolScope, "computer")) return null;
  return placeUnavailable("cloud", { state: "cc-tools-off", params: { bot }, source });
}

export class PlaceUnavailableError extends Error {
  readonly place: Surface;
  readonly row: PlaceRow;
  constructor(place: Surface, row: PlaceRow, cloudHome = false) {
    super(placeRowText(row, cloudHome ? "my-cloud" : undefined));
    this.name = "PlaceUnavailableError";
    this.place = place;
    this.row = row;
  }
}

export function placeUnavailable(place: Surface, row: PlaceRow, cloudHome = false): PlaceUnavailableError {
  return new PlaceUnavailableError(place, row, cloudHome);
}

export function surfaceLabel(surface: Surface): string {
  switch (surface) {
    case "cloud":
      return "the cloud computer";
    case "vm":
      return "the Local VM";
    case "local":
      return "this computer";
    case "browser":
      return "the built-in browser";
  }
}

/** This computer is the person's own: web work goes elsewhere first, and their first-use question is the harness's to ask. */
const WEB_WORK_ORDER = "For web work such as finding, booking or looking something up, use, in this order:";
const YOUR_COMPUTER_LAST =
  " Use their own browser or screen only when the task needs their own signed-in session and nothing else works. Before your first action on it in a request, OpenMausBot asks them once whether you may, at every approval level except Full access: do not ask in chat yourself, and if they say no, finish another way. " + PLAIN_WORDS;
const YOUR_COMPUTER_BESIDE_BROWSER =
  ` This computer is the person's own: their screen, their apps and the browsers they are signed in to. For web work, use a connected app that does it first. When browser work is allowed and the user has not configured a browser workflow, try your built-in browser, then a cloud computer if select_computer offers one.${YOUR_COMPUTER_LAST}`;
const YOUR_COMPUTER_ALONE =
  ` Everything you do on screen happens on this computer, which is the person's own: their screen, their apps and the browsers they are signed in to; there is no built-in browser of yours this turn. ${WEB_WORK_ORDER} a connected app that does it, web search and fetching pages, a cloud computer if select_computer offers one.${YOUR_COMPUTER_LAST} If you need the user to sign in, tell them it is on this computer.`;

/** A connected app does a task more cheaply and surely than any screen, and one that is refused or broken is the person's
 * to fix: worked around on a screen, it stays broken and they never hear why. */
const CONNECTED_APP_FIRST =
  " When a connected app can do the task, use it before any browser or screen. If that app is refused or fails, say so in one plain line with what fixes it (connecting it, or who can). If the app instructions rule out a screen, never offer or use one, even on request. If the app was refused or failed and a screen is allowed, ask before using it instead.";

/** Both surfaces stay mounted for the whole turn: a task that needs a website and a desktop app uses each for its part. */
const BOTH_IN_ONE_TASK =
  "Both stay available for the whole turn, so one task can use each for its own part (for example a website in the built-in browser and a desktop app or file on the computer) without asking anyone to switch; keep any one website on one surface for the whole task, and say in one short sentence which surface you move to.";

const RESTATE_SENTENCE =
  " Before your first action on a screen or page in a task, say in one short sentence where you are working, using that same name.";

const PLACE_CONTROL = "the Screen panel";
const ASK_TO_SWITCH = `explain the mismatch and ask the user to change where this conversation works in ${PLACE_CONTROL}`;
const REPORT_BACK = "tell the bot that gave you this job which place you need and end your turn, because no person watches this conversation";

function surfaceAuthority(browser: boolean, cloudHome: boolean, switchAdvice: string): string {
  const tools = browser
    ? "For browser work, follow the user's explicitly configured browser workflow and fallback order using only available tools allowed on the selected surface. A preference cannot change the destination, bypass permissions or override connected-app rules. By default, use OpenMausBot's mounted browser/computer tools first"
    : "For screen tasks, use OpenMausBot's mounted computer tools first";
  const places = cloudHome
    ? `the cloud computer is remote${browser ? ", the built-in browser is a separate browser," : ""} and ${UNREACHABLE_OWN}`
    : browser
      ? "this computer is the user's host, Local VM is an isolated desktop, the cloud computer is remote, and the built-in browser is a separate browser"
      : "this computer is the user's host, Local VM is an isolated desktop, and the cloud computer is remote";
  return ` ${tools}. In all cases, inspect the target, perform the action, and verify its result before claiming success. Discover deferred tools by their server/name when needed. Do not substitute the provider's own desktop${browser ? ", a shell-launched browser," : ""} or another automation path for the selected OpenMausBot surface. Ordinary code and file tasks may still use their normal tools. Announcing an action is not performing it. A request naming another place does not move these tools: ${places}. If the requested place differs from the mounted one, ${switchAdvice}; never act on a different computer or describe a host window as a VM.`;
}

/** The one control that moves a bot onto this computer, in the app's own words (en.json chat.botScreen,
 * computer.simple.whereWorks, vm.dest.local). A bot left to guess sent the person to a "Settings → Computers" screen it made up. */
export function whereWorksControl(bot: string): string {
  return `open Bot's screen in this chat and choose This computer under “Where ${bot} works”`;
}

/** Each place as the person's Screen panel names it. */
const PLACE_NAMES: Record<Surface, string> = {
  cloud: "its Cloud desktop", vm: "its Private desktop", local: "This computer", browser: "the built-in Browser",
};

/** What a bot says and does when work needs this computer's own files but the turn works elsewhere. `canSelect`: this
 * turn may call select_computer, the switch the person allows with one tap; otherwise only the person's own choice moves
 * it. `botId`: the bot's own id, so a person's own request can keep This computer as its Works on through app_settings;
 * only such a turn hears it, since an allow-once tap or an automation is never a lasting choice. */
export function thisComputerSwitch(input: { place: Surface | null; bot: string; canSelect: boolean; botId?: string }): string {
  const where = input.place && input.place !== "local"
    ? `This bot works on ${PLACE_NAMES[input.place]}, not on this computer.` : "This bot does not work on this computer this turn.";
  const how = input.canSelect
    ? `say so in one line, call select_computer with surface "local", then end your turn; the request continues on this computer by itself, and the person allows it with one tap unless they gave you Full access. If select_computer refuses, ask the person to ${whereWorksControl(input.bot)}`
    : `ask the person to ${whereWorksControl(input.bot)}`;
  const keep = input.canSelect && input.botId
    ? ` When the person asks you to keep using this computer, also keep it there: app_settings set, id "bots.settings", value {"botId":"${input.botId}","computer":"local"}; it applies at once with Undo.`
    : "";
  return `${where} For ordinary code and file tasks, use your own shell and file tools when they can already access the requested files within their existing sandbox and permissions; a local path alone does not require switching computers. `
    + `To use this computer's OpenMausBot desktop or file tools, switch it to This computer: ${how}.${keep} No other setting or menu does this, so never name one.`;
}

/** A path only this computer's own disk has, by the platform this server runs on; another place never has it. */
const HOST_PATHS: Partial<Record<NodeJS.Platform, { pattern: RegExp; example: string }>> = {
  win32: { pattern: /(?:^|[\s"'`=(,;|>])(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|%(?:USERPROFILE|HOMEPATH|OneDrive\w*)%)/i, example: "C:\\Users\\…" },
  darwin: { pattern: /(?:^|[\s"'`=(,;|>])\/Users\/[^/\s"']/, example: "/Users/…" },
  linux: { pattern: /(?:^|[\s"'`=(,;|>])\/home\/(?!cua(?![\w.-]))[\w.-]/, example: "/home/…" },
};

/** Whether a command names a path on this computer's own disk, which a Private desktop never has. */
export function namesHostPath(command: unknown, platform: NodeJS.Platform = process.platform): boolean {
  return typeof command === "string" && Boolean(HOST_PATHS[platform]?.pattern.test(command));
}

/** A vm_exec command that failed and names such a path: only then does its result carry the switch to This computer.
 * A command that merely mentions one (writing it into a file, a volume flag) runs as written. */
export function failedOnHostPath(command: unknown, result: { exitCode?: unknown; timedOut?: unknown }, platform: NodeJS.Platform = process.platform): boolean {
  return Number(result.exitCode ?? 0) !== 0 && result.timedOut !== true && namesHostPath(command, platform);
}

/** On a server where This computer can be picked: a host path (or "my PC", when nothing is lent) is this computer, never the mounted place. */
function ownFilesSentence(own: { bot: string; botId?: string; platform: NodeJS.Platform; desktopApp?: boolean }, place: Surface | null, canSelect: boolean,
  lent?: ReadonlyArray<{ name: string; platform: LentPlatform | null }>): string {
  const example = HOST_PATHS[own.platform]?.example;
  const unreachable = place ? `, which ${surfaceLabel(place)} cannot reach` : "";
  const switchLine = thisComputerSwitch({ place, bot: own.bot, canSelect, ...(own.botId ? { botId: own.botId } : {}) });
  // A person who lends this server a computer has their own files there too: "my PC" no longer names this computer. A
  // server no desktop app runs (a VPS) can never be switched to This computer, so the lent computer is the only way.
  if (lent?.length) {
    return ` A file or folder at a path of this computer${example ? ` (a path such as ${example})` : ""} is on this computer${unreachable}. A file or folder on ${theirComputer(lent).theirs} is on that computer: reach it only through shared_computer, as above. When they don't say which computer a file is on, ask in one line.${own.desktopApp === false ? "" : ` ${switchLine}`}`;
  }
  return ` A file or folder on the person's own computer (${example ? `a path such as ${example}, ` : ""}their Desktop, Documents, Downloads or OneDrive, or "my PC") is on this computer${unreachable}, and it is never one of the shared computers. ${switchLine}`;
}

/** A Cloud home without the shared-computer tools cannot reach the person's own computer at all. */
const UNREACHABLE_OWN = "the user's own computer cannot be reached from here";

/** With the shared-computer tools, what the wording above says of every screen holds only for this turn's places. */
const OWN_COMPUTER_WORDING: ReadonlyArray<readonly [RegExp | string, string]> = [
  [/ Everything you do on screen happens (on|in) /, " The screen tools mounted this turn work $1 "],
  ["there is no desktop computer this turn", "no desktop computer is mounted this turn"],
  ["You cannot open apps, click, or inspect a screen through OpenMausBot.", "No place's tools can open apps, click, or inspect a screen this turn."],
];

/** A Cloud home has neither this computer nor a Local VM; each pair rewrites one phrase of the wording above. */
const CLOUD_HOME_WORDING: ReadonlyArray<readonly [string, string]> = [
  [" or describe a host window as a VM", ""],
  ["select an available Local VM without asking", "select an available cloud computer without asking"],
  [" Never silently replace an explicitly requested VM with the host desktop.", ""],
];

/** On a Cloud home the person's own computer is never one of the places above: shared_computer reaches it, whatever
 * place the conversation has. Saying it can't be reached there turned a bot away from a PC lent with its screen. */
function ownComputerSentence(lent: ReadonlyArray<{ name: string; platform: LentPlatform | null }>, place: string | null): string {
  const { theirs } = theirComputer(lent);
  return ` ${theirs[0]!.toUpperCase()}${theirs.slice(1)} is reached only through shared_computer, never select_computer: when they ask for something on it, check list_shared_computers, then use shared_computer on it (computer_tools, then computer_call, for its apps and screen), whatever this conversation is pinned to. If list_shared_computers says this conversation can't use it, or that it doesn't lend what you need, say so in one sentence${place ? ` and don't do it on ${place} instead unless they ask` : ""}.`;
}

/** How to choose a computer on a turn that may: the same for every such turn, so it can sit in the cached half of the
 * system prompt (computerSelectionPrompt) while a turn says only that it may (SELECTION_HERE). */
const SELECTION_RULES = " For a screen task, use select_computer with no arguments when you need to see the actual available targets, and pick the requested place from its result; if the user left the place open, use a suitable available target or surface auto instead of asking them to operate the menu. Browser-only work can stay in Browser; when it needs desktop apps or capabilities the current Browser lacks, select an available Local VM without asking the user to switch it manually. Choose before acting, and do not repeat completed actions if the task continues elsewhere. OpenMausBot can start an existing configured computer and highlight the selected target; if the right tools are already mounted, use them directly. On a pending switch, end this turn: the original request resumes automatically with the new tools, and then you must carry out the task. Ask for input only for a genuine blocker (missing setup, a required sign-in, an approval). Never silently replace an explicitly requested VM with the host desktop. If no suitable computer is running but its provider is configured, select_computer can provision one for this computer task; reuse existing resources first, and never provision just for ordinary chat or inspection.";
const SELECTION_HERE = " This turn you may choose where to work with select_computer, by your rules for choosing a computer.";

/** The standing half of choosing a computer, for a bot whose turns may choose; SELECTION_HERE says which turns do. */
export function computerSelectionPrompt(opts: { cloudHome?: boolean } = {}): string {
  let text = ` Choosing a computer, on a turn that says you may:${SELECTION_RULES}`;
  if (opts.cloudHome) for (const [desktop, cloudHome] of CLOUD_HOME_WORDING) text = text.replace(desktop, cloudHome);
  return text;
}

/** Built from what was actually mounted, never from the setting, so the model is only told about tools it can call.
 * `ownComputer`: on a Cloud home, the person's lent computers (newest first) when this turn has the shared-computer tools.
 * `lentToServer`: the same on any other server, for a person who lends it a computer. */
export function surfacePrompt(
  mounted: MountedSurfaces,
  opts: { pinned?: Surface | null; note?: string; /** browserMissingNote, while the browser is on but not mounted. */ browserMissing?: string; canSelect?: boolean; selectionRules?: boolean; cloudHome?: boolean; botOpened?: boolean;
    ownComputer?: ReadonlyArray<{ name: string; platform: LentPlatform | null }>;
    lentToServer?: ReadonlyArray<{ name: string; platform: LentPlatform | null }>;
    /** The bot's Works on is Auto: no place of its own was chosen (Off refuses the lent screen, and a chosen place is the person's). */
    worksOnAuto?: boolean;
    /** This computer can be picked for this bot here: its name, the platform this server runs on, and whether the desktop
     * app runs this server (false: a server no app launched, whose This computer no bot can use). */
    thisComputer?: { bot: string; botId?: string; platform: NodeJS.Platform; desktopApp?: boolean } } = {},
): string {
  const reportBack = opts.botOpened && !opts.canSelect;
  const computer = mounted.computer ? surfaceLabel(mounted.computer) : null;
  let text = "";
  if (mounted.computer === "local" && !opts.cloudHome) {
    text = mounted.browser
      ? ` Two surfaces are mounted this turn: the built-in browser (the browser server's browser_navigate, browser_snapshot, browser_click, browser_fill and friends) and this computer (the computer server's tools). Web tasks → the built-in browser by default. Desktop apps, files and shell → this computer tools. ${BOTH_IN_ONE_TASK} If you need the user to sign in, say which surface — the Browser tab or this computer.${YOUR_COMPUTER_BESIDE_BROWSER}`
      : YOUR_COMPUTER_ALONE;
  } else if (computer && mounted.browser) {
    // The two browsers usually share no cookies: "Web tasks → the built-in browser" alone sent a bot whose site was
    // signed in on the computer to a signed-out tab, where it asked the person to sign in again.
    text =
      ` Two surfaces are mounted this turn: the built-in browser (the browser server's browser_navigate, browser_snapshot, browser_click, browser_fill and friends) and ${computer} (the computer server's tools). Web tasks → the built-in browser by default. Desktop apps, files and shell → ${computer} tools. ${BOTH_IN_ONE_TASK} If you need the user to sign in, say which surface — the Browser tab or ${computer}. The built-in browser and ${computer} may not share sign-ins. When you pick the surface for a new task and the user did not name a place, if you already saw its site signed in on ${computer} with the account it needs, pick ${computer} instead of the Browser tab, unless the task needs something already in the Browser tab, such as a cart; if the site turns out signed out on ${computer}, use the Browser tab when it is signed in there.`;
  } else if (computer) {
    text =
      ` Everything you do on screen happens on ${computer}, web pages included, through its own browser; there is no separate built-in browser this turn. If you need the user to sign in, tell them it is on ${computer}.`;
  } else if (mounted.browser) {
    text =
      " Everything you do on screen happens in the built-in browser tab; there is no desktop computer this turn, but your own shell and file tools still work for ordinary code and file tasks, if you have them. If you need the user to sign in, tell them it is in the Browser tab of the Screen panel.";
  }
  if (text) text += RESTATE_SENTENCE + surfaceAuthority(mounted.browser, Boolean(opts.cloudHome), opts.canSelect
    ? "inspect connected choices with select_computer and select the requested available place; on a pending result end this turn so OpenMausBot can reconnect the correct tools and continue the original request"
    : reportBack ? REPORT_BACK : ASK_TO_SWITCH);
  else if (!opts.note && !opts.canSelect) {
    text = ` No computer or built-in browser tools are mounted this turn. You cannot open apps, click, or inspect a screen through OpenMausBot. If asked for screen work, ${reportBack ? REPORT_BACK : "explain this and ask the user to choose where this conversation works in the Screen panel"}; do not claim to have opened or checked it.`;
  }
  if (opts.pinned) {
    text += ` This conversation is pinned to ${surfaceLabel(opts.pinned)}; changing places requires ${opts.canSelect ? "select_computer or " : ""}the user's choice in ${PLACE_CONTROL}, not a different tool name.`;
  }
  if (opts.canSelect) text += opts.selectionRules === false ? SELECTION_HERE : SELECTION_RULES;
  if (opts.canSelect && !computer && !mounted.browser) text += " No computer or browser tools are mounted yet; select_computer is the way to connect them before screen work, not a reason to claim you already performed it.";
  if (computer || mounted.browser) {
    text += CONNECTED_APP_FIRST;
    if (mounted.browser) text += " For online research, use the selected OpenMausBot browser when a search service is unavailable.";
    text += " A failed tool proves only that this attempt failed, not that every browser is unavailable. Inspect the current page after navigation; report a sign-in page, redirect or error as such. A completed model turn is not proof that the user's task succeeded.";
  }
  if (opts.cloudHome) for (const [desktop, cloudHome] of CLOUD_HOME_WORDING) text = text.replace(desktop, cloudHome);
  if (opts.cloudHome && opts.ownComputer) {
    // What this turn's places reach, never every screen: their own computer is reachable too, through shared_computer.
    for (const [nowhere, places] of OWN_COMPUTER_WORDING) text = text.replace(nowhere, places);
    text = text.replace(UNREACHABLE_OWN, `${theirComputer(opts.ownComputer).theirs} is not one of these places`) + ownComputerSentence(opts.ownComputer, computer);
  }
  if (!opts.cloudHome && opts.lentToServer?.length) {
    for (const [nowhere, places] of OWN_COMPUTER_WORDING) text = text.replace(nowhere, places);
    text += ownComputerSentence(opts.lentToServer, computer);
    // With no place chosen, "select_computer is the way to connect them" read as the way to the lent computer too, and a
    // bot asked for desktop apps selected a Local VM that was never set up.
    if (opts.worksOnAuto && !computer && !opts.pinned) text += ` No other computer is set for this conversation: for desktop apps, use ${theirComputer(opts.lentToServer).theirs} through shared_computer, and don't select a Local VM or another place for it unless they ask.`;
  }
  if (opts.thisComputer && !opts.cloudHome && !reportBack && mounted.computer !== "local") {
    text += ownFilesSentence(opts.thisComputer, mounted.computer, Boolean(opts.canSelect), opts.lentToServer);
  }
  if (!computer && !mounted.browser) text += opts.browserMissing ?? "";
  return text + (opts.note ?? "");
}
