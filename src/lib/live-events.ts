// EventSource hides SSE comment keepalives, so liveness comes from the server's visible `ping` frame.
import { isDirectWebBrowser, serverOnThisComputer, websocketEvents } from "./websocket-events";
import type { ServerFrame } from "../../shared/wire";
import { cloudAsleep, markCloudAsleep, markCloudResumed, onCloudPower, sleepingFrame } from "./cloud-power";
import { relayEventSource, relayLink, type LiveEventSourceLike } from "./relay-server";
import { recordBotTextMessage, recordRuntimeEvent } from "./voice-latency-probe";
import { noteTurnEvent } from "@/state/turn-status";
import { notePageDraft, notePageShown } from "@/state/page-drafts";
import { forgetLiveReplies, noteLiveReplyEvent, noteLiveReplyMessage } from "@/state/live-reply";

export const LIVE_EVENTS_PATH = "/api/events";
export const LIVE_EVENTS_STALE_MS = 40_000;
export const LIVE_EVENTS_RETRY_MIN_MS = 500;
export const LIVE_EVENTS_RETRY_MAX_MS = 10_000;
const HELLO_BUDGET_MS = 3_000;
/** When a busy page is free again, browsers may run an overdue timer before the socket messages that came in meanwhile.
 * Counted in slices, each stretch the page was busy costs a waiting hello one slice at most. */
const HELLO_SLICE_MS = 250;
const RETRY_LIVE_EVENTS = "omb:retry-live-events";

/** What the page's live connection is doing, by a fixed word: the app's 30-second "still waiting" event names it. */
export const LIVE_PHASES = ["idle", "opening", "open", "retrying", "offline", "hidden", "asleep"] as const;
export type LivePhase = (typeof LIVE_PHASES)[number];
let livePhaseNow: LivePhase = "idle";
export function livePhase(): LivePhase {
  return livePhaseNow;
}
const isHiddenBrowser = (platform: Pick<LiveEventsPlatform, "isVisible">) =>
  !globalThis.window?.ogb?.platform && !platform.isVisible();
const holdReason = (platform: Pick<LiveEventsPlatform, "isOnline" | "isVisible">): LivePhase | null =>
  !platform.isOnline() ? "offline" : isHiddenBrowser(platform) ? "hidden" : cloudAsleep() ? "asleep" : null;

export function retryLiveEvents(): void {
  window.dispatchEvent(new Event(RETRY_LIVE_EVENTS));
}

export interface LiveFrame {
  kind: string;
  cursor?: string;
  resumed?: boolean;
  event?: unknown;
}

export type { LiveEventSourceLike };

interface ListenerTarget {
  addEventListener: (type: string, listener: () => void, capture?: boolean) => void;
  removeEventListener: (type: string, listener: () => void, capture?: boolean) => void;
}

export interface LiveEventsPlatform {
  createEventSource: (url: string) => LiveEventSourceLike;
  createWebSocket?: (url: string) => LiveEventSourceLike;
  windowTarget?: ListenerTarget;
  documentTarget?: ListenerTarget;
  isVisible: () => boolean;
  isOnline: () => boolean;
  now: () => number;
  /** Whether the desktop app knows the Cloud is asleep (My Cloud's page in the app: preload `home.power`); null where nothing
   * can say (a browser, another place, an older app). `recent`: the person woke or reconnected the page within
   * PERSON_WAKING_MS, so an "asleep" word the desktop read before then is read again first. */
  asleepElsewhere?: (recent?: boolean) => Promise<boolean> | null;
}

export interface LiveEventsHandlers {
  onFrame: (frame: LiveFrame) => void;
  /** The transport commits the new cursor only after this resolves true. */
  onSnapshotRequired: () => Promise<boolean>;
  onOpen?: () => void;
  onError?: () => void;
  /** Where the first connection resumes: the cursor of a snapshot already applied (`cursor` in GET /api/bots). The
   * server then sends what changed since, or asks for a new snapshot through onSnapshotRequired. */
  since?: string;
  staleMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
}

/** `screens: false` asks the server to leave out live screen frames; `window=1` tells it an app window is open;
 * `frames=thread` that this client keeps a bot's other threads when a bot frame says `tasksPartial`; `changes=any` that such a frame may
 * stand for any change, since an older answer does not undo it here (src/state/older-copies.ts); `runs=active` that it asks for an
 * automation's finished run by id, so whole bot frames leave those out, and that it hears of deleted threads; `replay=merged` that it
 * hands each event's id back as it got it, so the server may merge the words of several replies it missed. */
export function liveEventsUrl(options?: { since?: string | null; screens?: boolean }): string {
  const params = new URLSearchParams();
  if (options?.since) params.set("since", options.since);
  if (options?.screens === false) params.set("screens", "off");
  params.set("window", "1");
  params.set("frames", "thread");
  params.set("changes", "any");
  params.set("runs", "active");
  params.set("replay", "merged");
  return `${LIVE_EVENTS_PATH}?${params}`;
}

export interface LiveFrameListener {
  onFrame: (frame: ServerFrame) => void;
  onMissedFrames?: () => void;
  /** Draws live screens: while a listener with this is registered the stream carries screen frames; with none it does not. */
  screens?: boolean;
}

const liveFrameListeners = new Set<LiveFrameListener>();
const screenWishListeners = new Set<() => void>();
const screensWanted = () => [...liveFrameListeners].some((listener) => listener.screens);

export function listenLiveFrames(listener: LiveFrameListener): () => void {
  const before = screensWanted();
  liveFrameListeners.add(listener);
  if (screensWanted() !== before) for (const changed of screenWishListeners) changed();
  return () => {
    const wanted = screensWanted();
    liveFrameListeners.delete(listener);
    if (screensWanted() !== wanted) for (const changed of screenWishListeners) changed();
  };
}

/** A frame kept for later (before the first snapshot is drawn) needs no pixels: viewers saw them as it arrived. */
export function withoutScreenPixels(frame: ServerFrame): ServerFrame {
  if (frame.kind !== "screen") return frame;
  const { png: _png, ...rest } = frame;
  return { ...rest, png: "" };
}

/** Where frames of a bot open in place (src/lib/place-chat.ts) go: the store's own way in for this page's live frames. */
let placeSink: ((frame: LiveFrame) => void) | null = null;
export function placeFrames<T extends (frame: LiveFrame) => void>(sink: T): T {
  placeSink = sink;
  return sink;
}
export function placeFrame(frame: ServerFrame): void {
  // The chat's status line, steps and streaming reply read every live frame before the store does, as for this page's own.
  tapLiveFrame(frame);
  placeSink?.(frame as LiveFrame);
}

export function publishLiveFrame(frame: ServerFrame): void {
  for (const listener of liveFrameListeners) listener.onFrame(frame);
}

export function publishMissedFrames(): void {
  forgetLiveReplies();
  for (const listener of liveFrameListeners) listener.onMissedFrames?.();
}

export function isLivePing(frame: Pick<LiveFrame, "kind">): boolean {
  return frame.kind === "ping";
}

/** After the person wakes or reconnects My Cloud's page, its own retries are theirs this long: they never ask the desktop,
 * whose word may still say asleep (a Cloud woken from its page is not woken through the desktop). */
export const PERSON_MS = 30_000;
/** And until this long after, a question to the desktop asks it to read the Admin's word again first (a stopped Cloud starts in
 * about 20 s, at times more), as the window's own ask lasts (electron/home-ask.mjs). */
export const PERSON_WAKING_MS = 90_000;
/** The page asks the desktop at most this often; between questions it goes by the last answer. */
export const DESKTOP_ASK_GAP_MS = 15_000;

export function shouldReconnectLiveEvents(
  lastHeardAt: number,
  now: number,
  staleMs = LIVE_EVENTS_STALE_MS,
): boolean {
  return now - lastHeardAt >= staleMs;
}

function parseLiveFrame(data: string): LiveFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || Array.isArray(value) || Object(value) !== value) return null;
  const candidate = value as {
    kind?: unknown;
    cursor?: unknown;
    resumed?: unknown;
    event?: unknown;
  };
  if (candidate.kind !== String(candidate.kind)) return null;
  if (candidate.cursor !== undefined && candidate.cursor !== String(candidate.cursor)) return null;
  if (candidate.resumed !== undefined && candidate.resumed !== Boolean(candidate.resumed)) return null;
  return candidate as LiveFrame;
}

function tapLiveFrame(frame: ServerFrame): void {
  if (frame.kind === "runtime") {
    // The chat's status line reads every live runtime frame; none of them is stored.
    noteTurnEvent(frame.event);
    notePageDraft(frame.event);
    noteLiveReplyEvent(frame.event);
    recordRuntimeEvent(frame.event);
  } else if (frame.kind === "message" && frame.message?.role === "bot" && frame.message?.kind === "app") {
    notePageShown(frame.threadId, frame.message.id);
  } else if (frame.kind === "message" && frame.message?.role === "bot" && frame.message?.kind === "text") {
    noteLiveReplyMessage(frame.threadId, frame.message);
    recordBotTextMessage(frame.message, frame.threadId);
  }
}

function browserPlatform(overrides: Partial<LiveEventsPlatform>): LiveEventsPlatform | null {
  const NativeEventSource = globalThis.EventSource;
  const createEventSource =
    overrides.createEventSource ??
    ((url: string) => {
      const relay = relayLink();
      if (relay) return relayEventSource(relay, url);
      if (!NativeEventSource) throw new Error("no EventSource");
      const native = new NativeEventSource(url);
      const adapter: LiveEventSourceLike = {
        onopen: null,
        onerror: null,
        onmessage: null,
        close: () => native.close(),
      };
      native.onopen = () => adapter.onopen?.();
      native.onerror = () => adapter.onerror?.();
      native.onmessage = (event) => adapter.onmessage?.(event);
      return adapter;
    });
  const socket = overrides.createWebSocket ?? (!overrides.createEventSource && isDirectWebBrowser() ? websocketEvents : undefined);
  if (!socket && !overrides.createEventSource && !NativeEventSource && !relayLink()) return null;

  const browserWindow = globalThis.window;
  const browserDocument = globalThis.document;
  return {
    createEventSource,
    createWebSocket: socket,
    windowTarget:
      overrides.windowTarget ??
      (browserWindow
        ? {
            addEventListener: (type, listener, capture) => browserWindow.addEventListener(type, listener, capture === true),
            removeEventListener: (type, listener, capture) => browserWindow.removeEventListener(type, listener, capture === true),
          }
        : undefined),
    documentTarget:
      overrides.documentTarget ??
      (browserDocument
        ? {
            addEventListener: (type, listener) => browserDocument.addEventListener(type, listener),
            removeEventListener: (type, listener) => browserDocument.removeEventListener(type, listener),
          }
        : undefined),
    isVisible:
      overrides.isVisible ?? (() => !browserDocument || browserDocument.visibilityState === "visible"),
    isOnline: overrides.isOnline ?? (() => serverOnThisComputer() || globalThis.navigator?.onLine !== false),
    now: overrides.now ?? Date.now,
    asleepElsewhere: overrides.asleepElsewhere ?? ((recent?: boolean) => {
      const power = browserWindow?.ogb?.home?.power;
      return power ? power(recent === true).then((answer) => answer?.asleep === true, () => false) : null;
    }),
  };
}

export function openLiveEvents(
  handlers: LiveEventsHandlers,
  platformOverrides: Partial<LiveEventsPlatform> = {},
): () => void {
  const platform = browserPlatform(platformOverrides);
  if (!platform) {
    handlers.onError?.();
    return () => {};
  }

  const staleMs = handlers.staleMs ?? LIVE_EVENTS_STALE_MS;
  const retryMinMs = Math.max(1, handlers.retryMinMs ?? LIVE_EVENTS_RETRY_MIN_MS);
  const retryMaxMs = Math.max(retryMinMs, handlers.retryMaxMs ?? LIVE_EVENTS_RETRY_MAX_MS);
  const staleCheckMs = Math.min(10_000, Math.max(250, staleMs / 2));

  // A direct browser tries the socket first. One that never says hello (a proxy that blocks upgrades, or a browser this
  // server keeps on the event stream, such as an unpaired one on this computer) falls back to the event stream for good:
  // at once if no socket ever opened here, else after three in a row.
  let socketFeed = Boolean(platform.createWebSocket);
  let socketWorked = false;
  let socketMisses = 0;
  let sourceIsSocket = false;
  const createSource = (url: string) => (sourceIsSocket && platform.createWebSocket ? platform.createWebSocket(url) : platform.createEventSource(url));
  const socketMissed = () => {
    if (!sourceIsSocket || helloReceived) return;
    socketMisses += 1;
    if (socketMisses >= (socketWorked ? 3 : 1)) {
      socketFeed = false;
      retryAttempt = 0;
    }
  };
  let helloReceived = false;
  let helloBudget = HELLO_BUDGET_MS;
  let stopped = false;
  let source: LiveEventSourceLike | null = null;
  let sourceScreens = screensWanted();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;
  let helloStartedAt = 0;
  let helloSlice = 0;
  let retryAttempt = 0;
  let cursor: string | null = handlers.since ?? null;
  let lastHeardAt = platform.now();
  let snapshotGeneration = 0;
  let pendingSnapshot: {
    generation: number;
    source: LiveEventSourceLike;
    boundaryCursor: string | null;
    newestFrameCursor: string | null;
  } | null = null;

  const clearRetry = () => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const closeSource = () => {
    const current = source;
    source = null;
    clearTimeout(helloTimer);
    helloTimer = undefined;
    if (!current) return;
    if (pendingSnapshot?.source === current) {
      snapshotGeneration += 1;
      pendingSnapshot = null;
    }
    current.onopen = null;
    current.onerror = null;
    current.onmessage = null;
    current.close();
  };

  let connect: () => void;
  const scheduleReconnect = () => {
    // A Cloud home that went to sleep: reconnecting would wake it. The person's next action does (src/lib/cloud-power.ts).
    if (stopped) return;
    const hold = holdReason(platform);
    livePhaseNow = hold ?? "retrying";
    if (retryTimer !== null || hold) return;
    const exponent = Math.min(retryAttempt, 20);
    const delay = Math.min(retryMaxMs, retryMinMs * 2 ** exponent);
    retryAttempt += 1;
    const retry = () => {
      if (stopped || retryTimer !== timer) return;
      clearRetry();
      if (isHiddenBrowser(platform)) return;
      unlessAsleep(() => { if (!isHiddenBrowser(platform)) connect(); });
    };
    const timer = setTimeout(retry, delay);
    retryTimer = timer;
    if (!platform.isVisible() && delay >= 500 && delay <= 10_000) {
      void globalThis.window?.ogb?.retryDelay?.(delay).then(retry, () => {});
    }
  };
  /** A reconnect nobody asked for just now (back online, shown again, the stale check, the retry after a loss) asks the desktop
   * first where it can say: a Cloud it knows is asleep is left asleep, as after the Cloud's own "sleeping" frame (a page can
   * miss that frame), until the person is back (src/lib/cloud-power.ts). A person's own return reconnects at once. */
  // `desktopAsk`: the question in flight; a reconnect since (the person's) makes its answer stale.
  // `personSeq`: counts the person's clicks and keys here; one since a question began wins over its answer.
  // `personAt`: when the person last woke or reconnected the page; for PERSON_MS after it the page's own retries are theirs.
  // `asked`: the desktop's last answer and when, reused for DESKTOP_ASK_GAP_MS. `quietByDesktop`: the page went quiet on it.
  let askingDesktop = false, desktopAsk = 0, personSeq = 0, personAt = -Infinity, quietByDesktop = false;
  let asked: { at: number; asleep: boolean } | null = null;
  const unlessAsleep = (go: () => void) => {
    if (askingDesktop) return;
    const now = platform.now();
    // The person just woke it here: the desktop may not know yet (its word can still say asleep), so their retries go on.
    if (now - personAt < PERSON_MS) { go(); return; }
    const cached = asked && now - asked.at < DESKTOP_ASK_GAP_MS ? asked.asleep : null;
    if (cached === false) { go(); return; }
    const asking = cached === true ? Promise.resolve(true) : platform.asleepElsewhere?.(now - personAt < PERSON_WAKING_MS) ?? null;
    if (!asking) { go(); return; }
    askingDesktop = true;
    const question = ++desktopAsk, seen = personSeq;
    void asking.then((asleep) => {
      if (question !== desktopAsk) return;
      askingDesktop = false;
      if (cached === null) asked = { at: now, asleep };
      if (stopped) return;
      if (!asleep || personSeq > seen) { go(); return; }
      clearRetry();
      closeSource();
      quietByDesktop = true;
      quietCheck ??= setInterval(checkQuiet, DESKTOP_ASK_GAP_MS);
      markCloudAsleep();
      livePhaseNow = "asleep";
    });
  };
  /** Quiet on the desktop's word (not the Cloud's own frame): asked again each DESKTOP_ASK_GAP_MS while shown, and the page
   * goes on by itself once the desktop says it is awake (woken from a phone, on schedule), as if it had never been quiet. */
  let quietCheck: ReturnType<typeof setInterval> | null = null;
  const stopQuietCheck = () => { quietByDesktop = false; if (quietCheck !== null) clearInterval(quietCheck); quietCheck = null; };
  const checkQuiet = () => {
    if (stopped || !quietByDesktop || !cloudAsleep() || isHiddenBrowser(platform) || !platform.isOnline() || askingDesktop) return;
    const asking = platform.asleepElsewhere?.(false) ?? null;
    if (!asking) return;
    askingDesktop = true;
    const question = ++desktopAsk;
    void asking.then((asleep) => {
      if (question !== desktopAsk) return;
      askingDesktop = false;
      asked = { at: platform.now(), asleep };
      if (!stopped && !asleep && quietByDesktop && cloudAsleep()) markCloudResumed();
    });
  };

  const connectionLost = (current: LiveEventSourceLike) => {
    if (stopped || source !== current) return;
    socketMissed();
    closeSource();
    handlers.onError?.();
    scheduleReconnect();
  };

  const updateHelloDeadline = () => {
    if (!source || helloReceived || !sourceIsSocket) return;
    if (holdReason(platform)) {
      if (helloTimer !== undefined) {
        helloBudget -= Math.min(helloSlice, platform.now() - helloStartedAt);
        clearTimeout(helloTimer);
        helloTimer = undefined;
      }
    } else if (helloTimer === undefined) {
      const current = source;
      helloStartedAt = platform.now();
      helloSlice = Math.min(HELLO_SLICE_MS, helloBudget);
      helloTimer = setTimeout(() => {
        helloTimer = undefined;
        if (holdReason(platform)) return;
        helloBudget -= helloSlice;
        if (helloBudget > 0) updateHelloDeadline();
        else connectionLost(current);
      }, helloSlice);
    }
  };

  connect = () => {
    if (!stopped && !source) livePhaseNow = (!platform.isOnline() ? "offline" : cloudAsleep() ? "asleep" : null) ?? "opening";
    if (stopped || source || !platform.isOnline() || cloudAsleep()) return;
    let current: LiveEventSourceLike;
    try {
      sourceScreens = screensWanted();
      helloReceived = false;
      helloBudget = HELLO_BUDGET_MS;
      sourceIsSocket = socketFeed;
      current = createSource(liveEventsUrl({ since: cursor, screens: sourceScreens }));
    } catch {
      socketMissed();
      handlers.onError?.();
      scheduleReconnect();
      return;
    }

    source = current;
    updateHelloDeadline();
    lastHeardAt = platform.now();
    current.onopen = () => {
      if (stopped || source !== current || sourceIsSocket) return;
      lastHeardAt = platform.now();
      livePhaseNow = "open";
      handlers.onOpen?.();
    };
    current.onerror = () => connectionLost(current);
    current.onmessage = (event) => {
      if (stopped || source !== current) return;
      lastHeardAt = platform.now();

      const frame = parseLiveFrame(event.data);
      if (!frame) return;

      if (sourceIsSocket && !helloReceived && frame.kind !== "hello") return;

      if (isLivePing(frame)) {
        // An open event only proves a handshake; a ping proves the stream stayed usable.
        retryAttempt = 0;
        return;
      }

      if (frame.kind === "hello") {
        if (sourceIsSocket && !helloReceived) {
          if (typeof frame.resumed !== "boolean" || typeof frame.cursor !== "string") return;
          helloReceived = true;
          socketWorked = true;
          socketMisses = 0;
          clearTimeout(helloTimer);
          helloTimer = undefined;
          livePhaseNow = "open";
          handlers.onOpen?.();
        }
        // Replay frames follow `resumed:true`: advancing to hello's cursor now could skip one if the socket dies mid-replay.
        if (frame.resumed === false) {
          const generation = ++snapshotGeneration;
          pendingSnapshot = {
            generation,
            source: current,
            boundaryCursor: frame.cursor || null,
            newestFrameCursor: null,
          };
          void (async () => {
            let loaded = false;
            try {
              loaded = await handlers.onSnapshotRequired();
            } catch {
              loaded = false;
            }
            const pending = pendingSnapshot;
            if (
              stopped ||
              source !== current ||
              !pending ||
              pending.generation !== generation
            ) {
              return;
            }
            if (!loaded) {
              pendingSnapshot = null;
              connectionLost(current);
              return;
            }
            cursor = pending.newestFrameCursor ?? pending.boundaryCursor;
            pendingSnapshot = null;
            onScreenWish();
          })();
        }
      } else if (event.lastEventId) {
        if (pendingSnapshot?.source === current) {
          pendingSnapshot.newestFrameCursor = event.lastEventId;
        } else {
          cursor = event.lastEventId;
        }
      }

      if (sleepingFrame(frame as LiveFrame & { state?: unknown })) {
        // The home agreed to sleep: close quietly (not a lost connection) and stay closed until the person is back. The
        // cursor is past this frame by now, so waking never resumes before it: a Cloud that replays it would close us again.
        clearRetry();
        closeSource();
        markCloudAsleep();
        livePhaseNow = "asleep";
        return;
      }

      if (frame.kind !== "hello") {
        tapLiveFrame(frame as ServerFrame);
        handlers.onFrame(frame);
      }
    };
  };

  const reconnectNow = (reportDisconnect: boolean) => {
    if (!stopped && !platform.isOnline()) livePhaseNow = "offline";
    if (stopped || !platform.isOnline()) return;
    desktopAsk++;
    askingDesktop = false;
    clearRetry();
    if (source) {
      closeSource();
      if (reportDisconnect) handlers.onError?.();
    }
    connect();
  };

  /** `person`: the window came to the front, so it reconnects at once (waking the Cloud); otherwise it asks first (`unlessAsleep`). */
  const recover = (person = false) => {
    // Background tabs suspend timers and network delivery: recover once on wake.
    if (stopped || holdReason(platform)) return;
    if (source && sourceIsSocket && !helloReceived) return;
    if (!source || shouldReconnectLiveEvents(lastHeardAt, platform.now(), staleMs)) {
      if (person) reconnectNow(source !== null);
      else unlessAsleep(() => recover(true));
    }
  };
  const onOnline = () => { updateHelloDeadline(); recover(); };
  const onFocus = () => {
    if (platform.isVisible()) { personAt = platform.now(); recover(true); }
  };
  const onVisibilityChange = () => {
    updateHelloDeadline();
    if (platform.isVisible()) recover();
  };
  const onRetry = () => {
    if (platform.isVisible() && !cloudAsleep()) { personAt = platform.now(); reconnectNow(true); }
  };

  const onScreenWish = () => queueMicrotask(() => {
    if (source && cursor && !pendingSnapshot && screensWanted() !== sourceScreens) reconnectNow(false);
  });
  screenWishListeners.add(onScreenWish);
  connect();
  const staleTimer = setInterval(() => recover(), staleCheckMs);
  // The person is back after the Cloud slept: reconnect at once, which wakes it.
  const stopPower = onCloudPower((asleep, person) => {
    updateHelloDeadline();
    if (asleep) return;
    stopQuietCheck();
    if (person) personAt = platform.now();
    reconnectNow(false);
  });
  platform.windowTarget?.addEventListener("online", onOnline);
  platform.windowTarget?.addEventListener("offline", updateHelloDeadline);
  platform.windowTarget?.addEventListener("focus", onFocus);
  // Capture: a dialog that stops a key from bubbling still counts as the person here.
  const onPerson = () => { personSeq++; };
  platform.windowTarget?.addEventListener("pointerdown", onPerson, true);
  platform.windowTarget?.addEventListener("keydown", onPerson, true);
  platform.windowTarget?.addEventListener(RETRY_LIVE_EVENTS, onRetry);
  platform.documentTarget?.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    if (stopped) return;
    stopped = true;
    screenWishListeners.delete(onScreenWish);
    stopPower();
    clearInterval(staleTimer);
    stopQuietCheck();
    clearRetry();
    closeSource();
    platform.windowTarget?.removeEventListener("online", onOnline);
    platform.windowTarget?.removeEventListener("offline", updateHelloDeadline);
    platform.windowTarget?.removeEventListener("focus", onFocus);
    platform.windowTarget?.removeEventListener("pointerdown", onPerson, true);
    platform.windowTarget?.removeEventListener("keydown", onPerson, true);
    platform.windowTarget?.removeEventListener(RETRY_LIVE_EVENTS, onRetry);
    platform.documentTarget?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
