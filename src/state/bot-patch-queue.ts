import type { Bot, BotAnnouncement } from "./store";
import { relayLink } from "../lib/relay-server";

export function taskRoutingSaved(saved: BotAnnouncement, expected: Bot): boolean {
  return (saved.taskRouting ?? null) === (expected.taskRouting ?? null) &&
    (["free", "daily", "advanced"] as const).every(name => {
      const a = saved.taskRoutingTiers?.[name] ?? null, b = expected.taskRoutingTiers?.[name] ?? null;
      if (a === false || b === false || a === null || b === null) return a === b;
      return a.instanceId === b.instanceId && a.model === b.model && a.effort === b.effort && a.variant === b.variant;
    });
}

export type BotUpdatePatch = Partial<
  Pick<
    Bot,
    | "name"
    | "title"
    | "description"
    | "soul"
    | "notifications"
    | "cloudBackend"
    | "autoStartVps"
    | "color"
    | "mascotExpression"
    | "mascotBody"
    | "mascotFaceColor"
    | "mascotBodyColor"
    | "mascotMaterial"
    | "avatarUrl"
    | "avatarCrop"
    | "avatarZoom"
    | "avatarFocusX"
    | "avatarFocusY"
    | "autoApprove"
    | "approvalMode"
    | "outbound"
    | "fallback"
    | "speakReplies"
    | "replyStyle"
    | "voice"
    | "liveVoice"
    | "voiceNotes"
    | "mayCallPhone"
    | "voiceNoteEveryReply"
    | "xResearch"
    | "teamFilesEdit"
    | "toolsOff"
    | "pinned"
    | "hidden"
    | "sidebarHidden"
    | "welcomed"
    | "section"
    | "pinnedMessageId"
    | "chiefOfStaff"
    | "composio"
    | "browser"
    | "browserProfile"
    | "memoryUpkeep"
    | "memoryLearnAboutMe"
    | "cacheKeepWarm"
    | "maxThreads"
    | "checkWork"
    | "mcpServers"
    | "modelSelection"
  >
> & {
  computer?: Bot["computer"] | null;
  imageModelSelection?: Bot["imageModelSelection"] | null;
  taskRouting?: Bot["taskRouting"] | null;
  taskRoutingTiers?: { [K in "free" | "daily" | "advanced"]?: import("../../shared/model-routing").TaskRoutingTier | null };
  connectorTools?: Bot["connectorTools"] | null;
  connectorScopes?: Bot["connectorScopes"] | null;
  phoneApps?: Bot["phoneApps"] | null;
  liveOverride?: Bot["liveOverride"] | null;
  /** null demotes a default bot to a regular one; the server clears the mark. Body only: bot state drops the field. */
  defaultBot?: Bot["defaultBot"] | null;
  /** The server's proof the local-auto warning was shown: wire-only, never folded into bot state. */
  acknowledgeLocalAuto?: boolean;
  applyToAllThreads?: boolean;
  keepThreadModels?: boolean;
  /** With modelSelection: the thread this client shows. Body only: Bot.threadId is the server's selection. */
  threadId?: string;
  /** The conversation to make main ("Set as main thread"); null clears it. Body only: the bot shows it as mainThreadId. */
  mainThreadChoice?: string | null;
};

export type BotStatePatch = Omit<
  BotUpdatePatch,
  "computer" | "imageModelSelection" | "taskRouting" | "connectorTools" | "connectorScopes" | "phoneApps" | "liveOverride" | "defaultBot" | "acknowledgeLocalAuto" | "applyToAllThreads" | "keepThreadModels" | "threadId" | "mainThreadChoice"
> & {
  mainThreadId?: string;
  computer?: Bot["computer"];
  imageModelSelection?: Bot["imageModelSelection"];
  taskRouting?: Bot["taskRouting"];
  connectorTools?: Bot["connectorTools"];
  connectorScopes?: Bot["connectorScopes"];
  phoneApps?: Bot["phoneApps"];
  liveOverride?: Bot["liveOverride"];
  defaultBot?: Bot["defaultBot"];
};

interface BotPatchQueueEntry {
  botId: string;
  fallback: BotAnnouncement;
  pending: BotUpdatePatch;
  inFlight: BotUpdatePatch;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  controller: AbortController | null;
  cancelled: boolean;
  idleWaiters: Array<(bot: BotAnnouncement | null) => void>;
}

export interface BotPatchQueueOptions {
  delayMs?: number;
  send: (
    botId: string,
    patch: BotUpdatePatch,
    signal: AbortSignal,
    current: BotAnnouncement,
    leaving: boolean,
  ) => Promise<BotAnnouncement>;
  reconcile: (botId: string, signal: AbortSignal) => Promise<BotAnnouncement | null>;
  onAuthoritative: (bot: BotAnnouncement, optimisticOverlay: BotStatePatch) => void;
  onError: (error: Error) => void;
}

export interface BotPatchQueue {
  enqueue: (botId: string, patch: BotUpdatePatch, fallback: BotAnnouncement) => void;
  flush: (botId: string) => Promise<BotAnnouncement | null>;
  /** Sends every edit still waiting out its pause now: the page is going away. */
  flushAll: () => void;
  overlayFor: (botId: string) => BotStatePatch;
  cancel: (botId: string) => void;
  /** Undo a dispose: StrictMode's dev mount probe runs the cleanup once against the same memoized queue. */
  revive: () => void;
  dispose: () => void;
}

const hasFields = (patch: BotUpdatePatch): boolean => Object.keys(patch).length > 0;
const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const isAbortError = (error: unknown): boolean =>
  Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");

const stateOverlay = (patch: BotUpdatePatch): BotStatePatch => {
  const {
    acknowledgeLocalAuto: _localAck,
    applyToAllThreads: _allThreads,
    keepThreadModels: _keepThreadModels,
    threadId: _threadId,
    mainThreadChoice,
    computer,
    imageModelSelection,
    taskRouting,
    connectorTools,
    connectorScopes,
    phoneApps,
    liveOverride,
    defaultBot,
    ...fields
  } = patch;
  const normalized: BotStatePatch = { ...fields };
  if (computer === null) normalized.computer = undefined;
  else if (computer !== undefined) normalized.computer = computer;
  if (imageModelSelection === null) normalized.imageModelSelection = undefined;
  else if (imageModelSelection !== undefined) normalized.imageModelSelection = imageModelSelection;
  if (taskRouting === null) normalized.taskRouting = undefined;
  else if (taskRouting !== undefined) normalized.taskRouting = taskRouting;
  if (defaultBot === null) normalized.defaultBot = undefined;
  else if (defaultBot !== undefined) normalized.defaultBot = defaultBot;
  if (connectorTools === null) normalized.connectorTools = undefined;
  else if (connectorTools !== undefined) normalized.connectorTools = connectorTools;
  if (connectorScopes === null) normalized.connectorScopes = undefined;
  else if (connectorScopes !== undefined) normalized.connectorScopes = connectorScopes;
  if (phoneApps === null) normalized.phoneApps = undefined;
  else if (phoneApps !== undefined) normalized.phoneApps = phoneApps;
  if (liveOverride !== undefined) normalized.liveOverride = liveOverride ?? undefined;
  // A pending choice shows as the bot's main thread, so a broadcast during the save does not revert it.
  if (typeof mainThreadChoice === "string") normalized.mainThreadId = mainThreadChoice;
  return normalized;
};

export function createBotPatchQueue(options: BotPatchQueueOptions): BotPatchQueue {
  const entries = new Map<string, BotPatchQueueEntry>();
  const delayMs = options.delayMs ?? 400;
  let disposed = false;

  const settleIfIdle = (entry: BotPatchQueueEntry) => {
    if (entry.running || entry.timer !== null || hasFields(entry.pending)) return;
    entries.delete(entry.botId);
    for (const resolve of entry.idleWaiters.splice(0)) resolve(entry.fallback);
  };

  const drain = async (entry: BotPatchQueueEntry, leaving = false): Promise<void> => {
    if (disposed || entry.running || entry.timer !== null || !hasFields(entry.pending)) return;
    entry.running = true;
    const patch = entry.pending;
    entry.pending = {};
    entry.inFlight = patch;
    const controller = new AbortController();
    entry.controller = controller;

    try {
      const bot = await options.send(entry.botId, patch, controller.signal, entry.fallback, leaving);
      if (disposed || entry.cancelled) return;
      entry.fallback = bot;
      // Saved, so it no longer goes over what the page heard since, which may be a later change of the same field.
      entry.inFlight = {};
      options.onAuthoritative(bot, stateOverlay(entry.pending));
    } catch (caught) {
      if (!disposed && !entry.cancelled) {
        const supersededApproval = controller.signal.aborted &&
          hasOwn(entry.pending, "approvalMode") &&
          isAbortError(caught);
        if (supersededApproval) return;
        // A lost HTTP response may still have committed and broadcast: re-read before rolling back.
        entry.inFlight = {};
        let bot: BotAnnouncement | null = entry.fallback;
        try {
          bot = await options.reconcile(entry.botId, controller.signal);
          if (bot) entry.fallback = bot;
        } catch {
        }
        // Deletion may cancel this lane mid-read; folding the result back would resurrect the bot.
        if (disposed || entry.cancelled) return;
        if (bot) options.onAuthoritative(bot, stateOverlay(entry.pending));
        options.onError(caught instanceof Error ? caught : new Error(String(caught)));
      }
    } finally {
      entry.controller = null;
      entry.inFlight = {};
      entry.running = false;
      if (!disposed && !entry.cancelled) {
        if (hasFields(entry.pending) && entry.timer === null) void drain(entry);
        settleIfIdle(entry);
      }
    }
  };

  const schedule = (entry: BotPatchQueueEntry) => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void drain(entry);
    }, delayMs);
  };

  return {
    enqueue(botId, patch, fallback) {
      if (disposed || !hasFields(patch)) return;
      const entry = entries.get(botId) ?? {
        botId,
        fallback,
        pending: {},
        inFlight: {},
        timer: null,
        running: false,
        controller: null,
        cancelled: false,
        idleWaiters: [],
      };
      entries.set(botId, entry);
      const pendingTiers = entry.pending.taskRoutingTiers, nextTiers = patch.taskRoutingTiers;
      entry.pending = { ...entry.pending, ...patch };
      if (pendingTiers && nextTiers && typeof pendingTiers === "object" && typeof nextTiers === "object") {
        entry.pending.taskRoutingTiers = { ...pendingTiers, ...nextTiers };
      }
      if (hasOwn(patch, "approvalMode") && !hasOwn(patch, "applyToAllThreads")) delete entry.pending.applyToAllThreads;
      // A private Full/Custom grant cannot be cancelled once it crosses the Electron bridge.
      const inFlightMode = entry.inFlight.approvalMode;
      if (
        entry.running &&
        (inFlightMode === "full" || inFlightMode === "custom") &&
        hasOwn(patch, "approvalMode") &&
        patch.approvalMode !== inFlightMode
      ) {
        entry.controller?.abort();
      }
      // Execution-boundary edits skip the debounce: work must never start under stale permissions or revoked tools.
      const immediate = Object.prototype.hasOwnProperty.call(patch, "approvalMode") ||
        Object.prototype.hasOwnProperty.call(patch, "modelSelection") ||
        Object.prototype.hasOwnProperty.call(patch, "connectorTools");
      if (immediate) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.timer = null;
        void drain(entry);
      } else {
        schedule(entry);
      }
    },

    flush(botId) {
      const entry = entries.get(botId);
      if (!entry) return Promise.resolve(null);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const idle = new Promise<BotAnnouncement | null>((resolve) => entry.idleWaiters.push(resolve));
      void drain(entry);
      settleIfIdle(entry);
      return idle;
    },

    flushAll() {
      for (const entry of entries.values()) {
        if (entry.timer === null) continue;
        clearTimeout(entry.timer);
        entry.timer = null;
        void drain(entry, true);
      }
    },

    overlayFor(botId) {
      const entry = entries.get(botId);
      return entry ? stateOverlay({ ...entry.inFlight, ...entry.pending }) : {};
    },

    cancel(botId) {
      const entry = entries.get(botId);
      if (!entry) return;
      entry.cancelled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.controller?.abort();
      entries.delete(botId);
      for (const resolve of entry.idleWaiters.splice(0)) resolve(null);
    },

    revive() {
      disposed = false;
    },

    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        entry.cancelled = true;
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.controller?.abort();
        for (const resolve of entry.idleWaiters.splice(0)) resolve(null);
      }
      entries.clear();
    },
  };
}

/** Browsers cancel an ordinary request when the page reloads; a keepalive one still arrives, if its body is under 64 KiB. */
export const keepaliveFits = (body: string) => new TextEncoder().encode(body).length < 60_000;

/** Saves every edit still waiting at once (`flushAll`) when the page is left; returns the listeners' removal. On a relay
 * pairing a leaving page's save can't be kept alive (the link ends with the page), so there it also saves when the page
 * is hidden, which comes first when a phone or tab puts the page away. */
export function flushWhenLeaving(queue: Pick<BotPatchQueue, "flushAll">, target: Pick<Window, "addEventListener" | "removeEventListener">,
  page: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document): () => void {
  const leaving = () => queue.flushAll();
  const hidden = () => { if (page.visibilityState === "hidden" && relayLink()) queue.flushAll(); };
  target.addEventListener("pagehide", leaving);
  target.addEventListener("beforeunload", leaving);
  page.addEventListener("visibilitychange", hidden);
  return () => {
    target.removeEventListener("pagehide", leaving);
    target.removeEventListener("beforeunload", leaving);
    page.removeEventListener("visibilitychange", hidden);
  };
}
