// What work that reaches a place over a link may do there depends on what this place is and where the work came from,
// never on which side of the link asked.
// - A computer (the desktop app, a home computer shared by link too) confines work from every other place unless that
//   place has the person's commands grant here: for their Clouds "Let Clouds run commands on this computer" (the
//   OpenMausBot icon's menu), for a server of their own that server's own grant. The desktop says both over its private
//   parent port (electron/link-commands-fact.mjs); until the server hears it, it holds them off.
// - A server or a Cloud runs work from the person's computer at the bot's own level: that computer already holds admin
//   there. Work from another server or Cloud is confined unless the person let that place run commands here, which this
//   place keeps itself (link-grants.ts).
// - Work whose source is not known (its place is no longer linked, its record is gone) is confined.
// Confined: no shell, no computer use, no reads outside the bot's working folders and no writes outside its working
// folder; nothing asks the person, and the bot is told why in one line. Work the person starts here and work going to
// another place are never limited here.
//
// Security: whether work came from another place, and from which, is read from this place's own records, never from what
// the hand-off says: only link.ts start(), for a frame its authenticated session carried, opens a root named
// `link-<hand-off id>` and keeps which place sent it; a turn started by what a far room member wrote gets a root that
// names that member's place (`farRoot`), an id no hand-off may carry (link.ts refuses it). Everything handed on under
// such a root keeps it. What a place is comes from what this place recorded when the link was made (link-peers.ts).
// Engines that cannot run a turn without their shell (no guestTurns: "confined") refuse such work with a line back to
// the sender, rather than run it at the bot's own level.
import { randomUUID } from "node:crypto";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { connectorAccessDecision } from "../../shared/connector-scopes.ts";
import { isConnectedAppsServer } from "../../shared/own-apps.ts";
import type { SendTurnInput } from "../contracts.ts";
import { outsideRouteRefused } from "../host/outside-fence.ts";
import { LINK_PREFIX, handoffOfRoot, type PlaceKind } from "./protocol.ts";

/** What the bot is told, and how a refusal ends. */
export const LINK_COMMANDS_OFF = "Running commands on this computer is off for work from My Cloud, so this work runs here without a shell, computer use, or writes outside this work's own folder. If it needs them, say so plainly: the person can turn on \"Let Clouds run commands on this computer\" from the OpenMausBot icon.";
/** Said back to the sender when this bot's engine cannot be kept from running commands. */
export const LINK_ENGINE_REFUSAL = "This bot's AI can't work on this computer without running commands, and running commands on this computer is off for work from My Cloud, so this was not started. The person can turn on \"Let Clouds run commands on this computer\" from the OpenMausBot icon, or give this bot an AI that can work without them.";
/** An action such work asked for that it may not take. */
export const LINK_ACTION_DENIED = "Not allowed for work from My Cloud while running commands on this computer is off.";
/** Told to a Codex bot as well: it reads files only through its shell. */
export const LINK_CODEX_NO_FILES = "This bot's AI reads files only through its shell, so it can't read any files here: work from what you were sent, and say so in your answer.";
/** A connected app's action that changes something, refused to such work. */
export const LINK_APP_WRITE_REFUSAL = "Work from My Cloud can only read from connected apps on this computer while running commands here is off: this action would change something, so it was not done. Say plainly what the person would need to do.";
/** A harness route such work may not use. */
export const LINK_ROUTE_REFUSAL = "Work from My Cloud can't do that on this computer while running commands here is off: it may not change settings, add tools, or start or schedule work outside this conversation. Finish what you can here and say plainly what the person would need to do.";
/** The desktop's word on the grants, over Electron's private parent port (electron/link-commands-fact.mjs): `on` for
 * the person's Clouds, `places` for each other place by its key (`s` and the link's key for it). */
export const LINK_COMMANDS_MESSAGE = "openmausbot:link-commands";

/** What a confined turn and its sender are told, naming the place the work came from. */
export interface LinkLines { commandsOff: string; engineRefusal: string; actionDenied: string; appWriteRefusal: string; routeRefusal: string }
const CLOUD_ON_COMPUTER: LinkLines = { commandsOff: LINK_COMMANDS_OFF, engineRefusal: LINK_ENGINE_REFUSAL, actionDenied: LINK_ACTION_DENIED, appWriteRefusal: LINK_APP_WRITE_REFUSAL, routeRefusal: LINK_ROUTE_REFUSAL };
/** Security: a place names itself, so its name is kept to plain words before a bot reads it in a line of the app's own. */
const plainName = (name: string | undefined): string => (name ?? "").replace(/[^\p{L}\p{N} ._'-]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60) || "another of the person's places";
/** The lines for work from `place`, a `source`, on a place that is `self`. A Cloud's work on a computer keeps the words
 * it always had. */
export function linkLines(self: PlaceKind, source: PlaceKind | undefined, place?: string): LinkLines {
  if (self === "computer" && source === "cloud") return CLOUD_ON_COMPUTER;
  const from = plainName(place), here = self === "computer" ? "this computer" : self === "cloud" ? "this Cloud" : "this server";
  const allow = `let ${from} run commands on ${here} in Settings`;
  return {
    commandsOff: `Running commands on ${here} is off for work from ${from}, so this work runs here without a shell, computer use, or writes outside this work's own folder. If it needs them, say so plainly: the person can ${allow}.`,
    engineRefusal: `This bot's AI can't work on ${here} without running commands, and running commands on ${here} is off for work from ${from}, so this was not started. The person can ${allow}, or give this bot an AI that can work without them.`,
    actionDenied: `Not allowed for work from ${from} while running commands on ${here} is off.`,
    appWriteRefusal: `Work from ${from} can only read from connected apps on ${here} while running commands here is off: this action would change something, so it was not done. Say plainly what the person would need to do.`,
    routeRefusal: `Work from ${from} can't do that on ${here} while running commands here is off: it may not change settings, add tools, or start or schedule work outside this conversation. Finish what you can here and say plainly what the person would need to do.`,
  };
}

/** The integrations such a turn never gets: this computer's screen and apps, the browser (it opens file: and the person's
 * own Chrome), the paired phones, the person's own MCP servers (commands run here), and the Data tools (their SQL reads
 * and writes files). The harness's own team tools, connected apps, email and hooks stay. */
const NOT_LENT = ["localComputer", "browser", "phone", "device", "custom", "mcpApps", "customResultBudgets", "data", "dweb"] as const;

/** Of the routes a confined turn may reach (host/outside-fence.ts), the ones that would change this computer's setup or
 * start work later outside this conversation's lineage, where it would run at a bot's own level; memory writes, which later
 * turns there obey; and the integrations' own routes, which such a turn is never given. Handing work on stays: it keeps
 * the lineage. */
const LATER_OR_SETUP: ReadonlySet<string> = new Set([
  "POST /api/internal/threads", "POST /api/internal/post-to-room", "POST /api/internal/retry-thread", "POST /api/internal/trigger-requests",
  "POST /api/internal/manage-room", "POST /api/internal/waits", "POST /api/internal/profile-requests", "POST /api/internal/model-requests",
  "POST /api/internal/team-setup-requests", "POST /api/internal/bot-deletion-requests", "POST /api/internal/create-bot",
  "POST /api/internal/skills/stage", "POST /api/internal/mcp-servers", "POST /api/internal/shared-computers", "POST /api/internal/connectors/request",
  "POST /api/internal/browser/mcp", "POST /api/internal/computer/mcp", "GET /api/internal/computer-control", "POST /api/internal/computer-control",
  "POST /api/internal/computer/journal", "POST /api/internal/data/mcp",
  "POST /api/internal/memory", "POST /api/internal/memory/log", "POST /api/internal/team-memory",
]);

/** Whether a limited turn's connected-app calls include one that changes something: every app counts as read-only. */
export function linkAppWriteRefused(calls: ReadonlyArray<{ slug: string; account?: string }>, toolkits: readonly string[]): boolean {
  return !connectorAccessDecision({ apps: Object.fromEntries(toolkits.map((toolkit) => [toolkit.toLowerCase(), "read" as const])) }, [...calls], toolkits).ok;
}

/** What a limited turn's coordinate_bots call may not do, whatever the bot it names: answer for the person a question that
 * waits outside this work (`forPerson`: never tried), answer work outside this work's lineage, or leave words in another
 * conversation that its next run, at that bot's own level, would read. A refusal, or null. */
export function linkHandOnRefusal(call: { answers?: string; post?: { wake: boolean } }, farSide: (nodeId: string) => boolean, refusal = LINK_ROUTE_REFUSAL): string | null {
  if (call.answers !== undefined && !farSide(call.answers)) return refusal;
  if (call.post && !call.post.wake) return refusal;
  return null;
}

// A confined turn is refused these (an engine runs their reads without asking a person), but a limited turn may use them:
// its host refuses their writes (appWriteRefusal).
const LINK_ONLY: ReadonlySet<string> = new Set(["POST /api/internal/icloudcalendar/mcp"]);

/** Whether a limited turn is refused this harness route: every route a confined turn is but LINK_ONLY, and LATER_OR_SETUP. */
export function linkRouteRefused(method: string, path: string): boolean {
  const route = `${method.toUpperCase()} ${path}`;
  return (outsideRouteRefused(method, path) && !LINK_ONLY.has(route)) || LATER_OR_SETUP.has(route);
}

export interface LinkLimitsDeps {
  /** What this place is. Security: read from how this server runs (index.ts), never from a link. */
  selfKind?: PlaceKind;
  /** On a server or a Cloud: the person let that place run commands here (link-grants.ts). */
  grant?(peer: string): boolean;
  /** What a linked place is, as this place recorded it when the link was made; undefined once it is no longer linked. */
  sourceKind?(peer: string): PlaceKind | undefined;
  /** The place a hand-off taken here came from, by the hand-off's id, from the link's own record of it. */
  source?(handoffId: string): string | undefined;
  placeName?(peer: string): string;
  /** Without `selfKind`: a place that limits nothing while this answers true, and everything from anywhere by the one
   * grant otherwise. Asked each time. */
  cloud?(): boolean;
  node(id: string): { rootId: string } | undefined;
  /** Whether this bot's engine runs a turn without its shell (its guestTurns is "confined"). */
  confinable(bot: { id: string }): boolean;
}

/** A root this place made for a room's turn of a far member (server/host/bot-link-rooms.ts): this place's own work. */
const ROOM_ROOT = /^link-room-/u;
/** A root for a turn here that what a member from another place wrote started, naming that place. */
const FAR_ROOT = /^link-from-([0-9a-f]{8})-/u;
/** Security: a hand-off whose id reads as one of this place's own roots is never taken (link.ts accept), so no place
 * can have its work read as a room's own or as another place's. */
export const FAR_ROOT_ID = /^(?:from|here|room)-/u;
/** Whether a root is one for work that came in from another place: opened by link.ts for a hand-off it took, or made
 * here for a turn that what a far member wrote started. */
export const farRoot = (rootId: string): boolean => rootId.startsWith(LINK_PREFIX) && !ROOM_ROOT.test(rootId);
/** The place such a root names itself, when it was made here for a far member's words. */
export const farRootPeer = (rootId: string): string | undefined => FAR_ROOT.exec(rootId)?.[1];

/** Whether coordinated work traces to the far side: its root is one for work that came in from another place. */
export function fromFarSide(nodeId: string | undefined, node: LinkLimitsDeps["node"]): boolean {
  return Boolean(nodeId) && farRoot(node(nodeId!)?.rootId ?? nodeId!);
}

/** The one rule. `source` undefined: the place the work came from is not known. `granted`: the person let that place
 * run commands on this one. */
export function linkConfines(self: PlaceKind, source: PlaceKind | undefined, granted: boolean): boolean {
  if (!source) return true;
  if (self === "computer") return !granted;
  return source !== "computer" && !granted;
}

/** The level a limited turn runs at: writes in the working folder only, never Full. Claude: Auto-accept edits (anything
 * outside asks, and is refused here). Codex: Ask, which is workspace-write with the shell off. An API model has no files
 * or shell once this computer's tools are gone, so it keeps its level for its connected apps. Ask stays Ask. */
export function linkLevel(own: ApprovalMode, driverKind: string | undefined): ApprovalMode {
  if (own === "ask") return "ask";
  if (driverKind === "claudeAgent") return "edits";
  if (driverKind === "codex") return "ask";
  return own;
}

/** A tool of the connected apps or Email, whose own routes refuse such work anything but reads (linkAppWriteRefused,
 * the Email host's read-only mode): so the engine's ask for it is answered at the bot's own level. */
const readsOnlyHere = (tool: string | undefined): boolean => {
  const server = tool?.startsWith("mcp__") ? tool.split("__")[1] ?? "" : "";
  return isConnectedAppsServer(server) || server === "email";
};

export function createLinkLimits(deps: LinkLimitsDeps) {
  let commandsLent = false;
  /** The desktop's word for each other place, by its key. */
  let places: Readonly<Record<string, boolean>> = {};
  /** The conversations a limited turn runs in now, with its engine kind and the lines it is told. */
  const running = new Map<string, { kind: string | undefined; lines: LinkLines }>();
  const self = deps.selfKind;
  const kindOf = (peer: string | undefined) => (peer ? deps.sourceKind?.(peer) : undefined);
  /** The place behind a far root, or undefined when this place holds no record of it. */
  const peerOf = (nodeId: string): string | undefined => {
    const rootId = deps.node(nodeId)?.rootId ?? nodeId;
    return deps.source?.(handoffOfRoot(rootId)) ?? farRootPeer(rootId);
  };
  const granted = (peer: string | undefined, kind: PlaceKind | undefined): boolean => {
    if (!peer || !kind) return false;
    if (self !== "computer") return deps.grant?.(peer) === true;
    return kind === "cloud" ? commandsLent && places.cloud !== false : places[`s${peer}`] === true;
  };
  /** Work from `peer` runs confined here now. */
  const off = (peer: string | undefined): boolean => {
    if (!self) return !commandsLent && !deps.cloud?.();
    const kind = kindOf(peer);
    return linkConfines(self, kind, granted(peer, kind));
  };
  const linesOf = (peer: string | undefined): LinkLines => (self ? linkLines(self, kindOf(peer), peer ? deps.placeName?.(peer) : undefined) : CLOUD_ON_COMPUTER);
  const limited = (nodeId: string | undefined): boolean => fromFarSide(nodeId, deps.node) && off(peerOf(nodeId!));

  return {
    /** This coordinated turn is work from another place, and that place may not run commands here: it runs limited. */
    limited,
    /** The same, as the lines such a turn is told, or false. `farPeer`: the turn was started here by what a member from
     * that place wrote in a room, so it runs limited as that place's work does. */
    says(nodeId: string | undefined, farPeer?: string): LinkLines | false {
      if (limited(nodeId)) return linesOf(peerOf(nodeId!));
      return farPeer !== undefined && off(farPeer) ? linesOf(farPeer) : false;
    },
    /** Work started here by what `peer` wrote (a far member's answer in a room here) runs limited now. */
    commandsOff: (peer?: string): boolean => off(peer),
    /** Whether coordinated work traces to the far side, grant or not. */
    farSide: (nodeId: string): boolean => fromFarSide(nodeId, deps.node),
    /** The place far work came from, by this place's own records; undefined for work started here or of no known place. */
    sourceOf: (nodeId: string | undefined): string | undefined => (fromFarSide(nodeId, deps.node) ? peerOf(nodeId!) : undefined),
    /** The root id for a turn started by what a member from `peer` wrote: everything handed on under it is known as that
     * place's. */
    farRoot: (peer?: string): ReturnType<typeof randomUUID> => `${LINK_PREFIX}${peer && /^[0-9a-f]{8}$/u.test(peer) ? `from-${peer}` : "here"}-${randomUUID()}`,
    /** At accept: why this bot cannot take work from `peer` now (its engine always has a shell), or null. */
    acceptRefusal: (bot: { id: string }, peer?: string): string | null => (off(peer) && !deps.confinable(bot) ? linesOf(peer).engineRefusal : null),
    /** The turn's input as its engine gets it. Unlimited: the same object, untouched. `limited`: the lines it is told,
     * or true for a Cloud's on a computer. */
    input<T extends SendTurnInput>(limited: boolean | LinkLines, instance: { driverKind?: string }, turn: T): T {
      if (!limited) return turn;
      const lines = limited === true ? CLOUD_ON_COMPUTER : limited;
      const { botSettingsFile: _settings, mcpFromUserConfig: _userMcp, preloadBrowserTools: _browser, approvalModeNow, ...rest } = turn;
      const integrations = turn.integrations ? { ...turn.integrations } : undefined;
      for (const key of NOT_LENT) if (integrations) delete integrations[key];
      const kind = instance.driverKind, told = kind === "codex" ? `${lines.commandsOff} ${LINK_CODEX_NO_FILES}` : lines.commandsOff;
      return {
        ...rest, linkLimited: true, confinedWhy: lines.commandsOff,
        text: `${turn.text}\n\n${told}`,
        ...(turn.recoveryText !== undefined ? { recoveryText: `${turn.recoveryText}\n\n${told}` } : {}),
        approvalMode: linkLevel(turn.approvalMode ?? "full", kind),
        ...(approvalModeNow ? { approvalModeNow: () => linkLevel(approvalModeNow(), kind) } : {}),
        ...(integrations ? { integrations } : {}),
      } as T;
    },
    /** A turn starts in this conversation: limited (with its engine kind, and its lines) or not. */
    begin(threadId: string, limited: boolean | LinkLines, driverKind: string | undefined): void {
      if (limited) running.set(threadId, { kind: driverKind, lines: limited === true ? CLOUD_ON_COMPUTER : limited }); else running.delete(threadId);
    },
    /** The limited turn running in this conversation, if any: what its permission requests are answered at, and what it
     * is told when something is refused. */
    held(threadId: string): { level(own: ApprovalMode, tool?: string): ApprovalMode; lines: LinkLines } | null {
      const turn = running.get(threadId);
      if (!turn) return null;
      return { level: (own, tool) => (readsOnlyHere(tool) ? own : linkLevel(own, turn.kind)), lines: turn.lines };
    },
    /** The desktop said which places may run commands here: every Cloud of the person's own (`on`), and each other place
     * by its key. True when the message was this. Security: anything but `true` is off. */
    receive(message: unknown): boolean {
      if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== LINK_COMMANDS_MESSAGE) return false;
      commandsLent = (message as { on?: unknown }).on === true;
      const said = (message as { places?: unknown }).places;
      places = Object.fromEntries(Object.entries(said && typeof said === "object" && !Array.isArray(said) ? said : {}).filter(([key]) => /^(?:cloud|s[0-9a-f]{8})$/u.test(key)).map(([key, on]) => [key, on === true]));
      return true;
    },
    commandsLent: () => commandsLent,
  };
}

export type LinkLimits = ReturnType<typeof createLinkLimits>;
