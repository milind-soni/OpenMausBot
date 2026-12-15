// A computer's end of the link (server/bot-link/link.ts): one exchange after another with its Cloud, each held open
// there until it has something to say, so both directions travel over requests this computer makes. It runs in the
// server, so the link holds with the app's window closed for as long as the computer is awake.
//
// A request that fails starts a new session after a wait that doubles up to a minute: each side then sends again whatever
// the other has not acknowledged. The Cloud's answer that it sleeps stops the asking until this computer has work for it
// or the app says the Cloud is awake (`start`), since any request would start a sleeping Cloud; the app looks every
// minute and never asks the Cloud itself to find out.
//
// This server starting parks the link too, whatever it knew of the Cloud before: it asks nothing until the app says the
// Cloud is awake, and an "awake" the app heard before the link parked (`heardAt`) is stale and starts nothing, since the
// Admin's word lags the Cloud going to sleep and any request would start it again.
//
// Work a person waits on (a hand-off or room turn from a person's own line: `onWanted(true)`) may wake a parked Cloud:
// the exchanges that follow are not marked background until one is answered, so the Cloud counts them as use and answers
// them even if it has not yet noticed it was woken. Such a wake is bounded: WAKE_TRIES exchanges within WAKE_MS, and
// WAKES_PER_HOUR wakes an hour; past those the link stays parked and wakes it by itself once an hour has passed since the
// oldest (the bot is told when), and once a wake gets no answer it stays parked until new work or the app's "awake".
// Work no person waits on (a routine's, a scheduled run's) never wakes it: it waits, parked, until the Cloud is awake for
// another reason (the app's "awake"), and is given up after a while (away.ts). Everything else (directory news, idle
// polls) stays background and is never sent while parked, so it never wakes the Cloud or keeps it awake. An answer to a
// foreground exchange is the Cloud's own word that it is awake (`answeredAt`): the app's "asleep" heard before it is stale
// and parks nothing, and an "asleep" or "awake" that does not say when the app heard it changes nothing. (A background
// answer proves less: a Cloud the Admin is putting to sleep still answers until it stops, and the next poll would start it.)
//
// A server or a computer of the person's own is asked the same way, with two things of its own.
// Security: its link was made with one identity, so before each new session it is asked who it is, with no sign-in, and
// a place that answers as another is sent nothing (`changed`, until the app pairs again). And a link whose address is
// this computer's end of an SSH tunnel asks nothing until the app says that tunnel is up (`release`), and stops at once
// when it says it is down (`hold`): with the tunnel down anything may listen on that port. A server starting holds it too.
import { createWriteStream, openAsBlob, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { BotLink, EndedLink, FileTransfer } from "./link.ts";
import { FILE_PATH, HOLD_MS, LEVEL_HEADER, PROTOCOL_LEVEL, SYNC_PATH, levelOf, syncAnswer, type FileWay, type Frame } from "./protocol.ts";
import { JSON_BODY_LIMIT_BYTES, readBoundedJson } from "../drivers/openai-chat-fetch.ts";

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
/** What the Cloud marks a held answer with while it goes to sleep (server/cloud-power.ts). */
const POWER_HEADER = "x-omb-cloud-power";
const BACKGROUND_HEADER = "x-omb-background";
/** One file may take this long to cross. */
const FILE_MS = 10 * 60_000;
/** A wake for work a person waits on: this long and this many exchanges at most (a stopped Cloud takes about 20 s to
 * start), and this many wakes in any hour. */
export const WAKE_MS = 150_000, WAKE_TRIES = 6, WAKES_PER_HOUR = 3;
const HOUR_MS = 60 * 60_000;
export const WAKE_RECHECK_MS = 60_000;

export interface DialerOptions {
  link: BotLink;
  /** The one place this dialer asks, by its key. Absent: the first link's place, whichever it is now. */
  peer?: string;
  /** Where to ask, and as whom. Absent: the first link's. */
  target?(): { origin: string; token: string } | null;
  /** The place is a Cloud, which may sleep: it is parked, woken for work a person waits on and left asleep otherwise, as
   * above. False for a server or a computer, which is only ever offline: it is asked again after each wait, for ever. */
  sleeps?: boolean;
  fetch?: typeof fetch;
  log?(line: string): void;
  holdMs?: number;
  firstRetryMs?: number;
  /** What this computer says its version reads; a test stands in for an older app with it. */
  level?: number;
  now?: () => number;
  /** How often a person's work waiting for the hour's wakes to allow another looks again (WAKE_RECHECK_MS). */
  recheckMs?: number;
  /** The link's address is this computer's end of an SSH tunnel now: it is held until the app says the tunnel is up. */
  tunnel?(): boolean;
  /** The identity the place was linked as, for a server or a computer: asked for before each new session. */
  identity?(): string | null;
}

export type Dialer = ReturnType<typeof createDialer>;

export function createDialer({ link, peer: only, target: targetOf, sleeps = true, fetch: fetchImpl = fetch, log = () => {}, holdMs = HOLD_MS, firstRetryMs = FIRST_RETRY_MS, level = PROTOCOL_LEVEL, now = Date.now, recheckMs = WAKE_RECHECK_MS, tunnel, identity }: DialerOptions) {
  const dial = () => (targetOf ? targetOf() : link.dial()), peerNow = () => only ?? link.cloudPeer();
  const far = sleeps ? "the Cloud" : "the other place";
  let running = false, stopped = true, asleep = false, needsPairing = false;
  /** `released`: the app said this link's tunnel is up, and has not said it is down since. `changed`: the place at the
   * link's address answered as another than the one it was linked as. */
  let released = false, changed = false;
  const gated = () => tunnel?.() === true && !released;
  /** `wake`: work a person waits on is waking the Cloud until `wakeUntil` or WAKE_TRIES exchanges (`wakeTries`), so
   * exchanges are not background until one is answered; `wakes`: when each wake of the last hour began. `provedAt`: when
   * the Cloud last answered a foreground exchange since the link last parked (its own word that it is awake); `staleSaid`: the
   * app's last "asleep" that was older, so it is logged once. */
  let wake = false, wakeUntil = 0, wakeTries = 0, provedAt = -Infinity, staleSaid: number | undefined | null = null;
  /** When the link last parked (this computer's clock): an app's "awake" heard before it is stale. `cloudAsleepAt`: when the
   * Cloud itself last answered that it sleeps, which the app holds as asleep (cloud-power.mjs `hold`), as Files and lending do. */
  let parkedAt = -Infinity, cloudAsleepAt = -Infinity;
  const wakes: number[] = [];
  let session = "", ack = 0, fresh = true, retryMs = firstRetryMs;
  let active: AbortController | null = null, held: AbortController | null = null;
  let wakeUp: (() => void) | null = null;
  const pause = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { wakeUp = null; resolve(); }, ms);
    timer.unref?.();
    wakeUp = () => { clearTimeout(timer); wakeUp = null; resolve(); };
  });
  const carriesWork = (frames: readonly { frame: Frame }[]) => frames.some(({ frame }) => frame.t === "handoff" || frame.t === "result" || frame.t === "cancel");

  /** A file's bytes, over requests of this computer's: put before the frame that names it, got after one that does. An
   * answer in the 400s says the Cloud will not take or does not have it (`gone`); anything else is tried again. */
  const fileUrl = (origin: string, id: string, way: FileWay, index: number, name: string, more: Record<string, string> = {}) => `${origin}${FILE_PATH}?${new URLSearchParams({ id, way, index: String(index), name, ...more })}`;
  const refusedFile = async (response: Response) => {
    const told = await readBoundedJson(response, JSON_BODY_LIMIT_BYTES).then((answer) => { const error = (answer as { error?: unknown } | null)?.error; return typeof error === "string" ? error : ""; }, () => "");
    return Object.assign(new Error(told || `${far} answered ${response.status}`), { gone: response.status >= 400 && response.status < 500 && ![401, 403, 408, 429].includes(response.status) });
  };
  const cloud = () => { const target = dial(); if (!target || gated() || changed) throw new Error("not linked"); return { ...target, headers: { authorization: `Bearer ${target.token}`, origin: target.origin } }; };
  const transfer: FileTransfer = {
    async holds(id, way, index, file) {
      const target = cloud();
      const response = await fetchImpl(fileUrl(target.origin, id, way, index, file.name, { probe: "1", bytes: String(file.bytes) }), { redirect: "error", signal: AbortSignal.timeout(30_000), headers: target.headers });
      if (!response.ok) throw await refusedFile(response);
      return (await readBoundedJson(response, JSON_BODY_LIMIT_BYTES) as { have?: unknown }).have === true;
    },
    async push(id, way, index, file) {
      const target = cloud();
      let body: Blob;
      try {
        // Node 24.0 openAsBlob() loses missing-file error codes.
        await stat(file.path);
        body = await openAsBlob(file.path);
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) throw Object.assign(error, { gone: true });
        throw error;
      }
      const response = await fetchImpl(fileUrl(target.origin, id, way, index, file.name), { method: "PUT", redirect: "error", signal: AbortSignal.timeout(FILE_MS),
        headers: { ...target.headers, "content-type": "application/octet-stream" }, body });
      if (!response.ok) throw await refusedFile(response);
      await response.body?.cancel();
    },
    async pull(id, way, index, meta, to) {
      const target = cloud();
      const response = await fetchImpl(fileUrl(target.origin, id, way, index, meta.name), { redirect: "error", signal: AbortSignal.timeout(FILE_MS), headers: target.headers });
      if (!response.ok || !response.body) throw await refusedFile(response);
      // No more than the frame said: a file that turns out larger is not kept.
      let taken = 0, over = false;
      const capped = new Transform({ transform(chunk: Buffer, _encoding, done) { taken += chunk.length; over = taken > meta.bytes; done(over ? new Error("too large") : null, chunk); } });
      try {
        await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), capped, createWriteStream(to, { mode: 0o600 }));
      } catch (error) {
        rmSync(to, { force: true });
        throw over ? Object.assign(new Error(`${meta.name} is larger than it was said to be`), { gone: true }) : error;
      }
      if (taken !== meta.bytes) { rmSync(to, { force: true }); throw new Error(`${meta.name} did not arrive whole`); }
    },
  };
  if (only === undefined) link.setTransfer(transfer); else link.setTransfer(transfer, only);
  // Another place's traffic never cuts this one's held exchange short.
  const stopListening = link.onOutgoing((changed?: string) => { const mine = only ?? link.cloudPeer?.(); if (changed === undefined || !mine || changed === mine) held?.abort(); });
  /** The wake had its time or its tries without an answer. */
  const wakeOver = () => wake && (now() >= wakeUntil || wakeTries >= WAKE_TRIES);
  const endWake = (peer: string | null) => { if (!wake) return; wake = false; if (peer) link.setWaking(peer, false); };
  /** A person's work that found the wakes of the last hour used up: it is tried again by itself once the oldest is an hour old. */
  let wakeAgain: NodeJS.Timeout | null = null;
  const wanted = (person: boolean, forPeer?: string): void => {
    // Security: work for another place never wakes this one.
    if (stopped || (forPeer !== undefined && forPeer !== peerNow())) return;
    if (wake && !wakeOver()) { wakeUp?.(); return; }
    const peer = peerNow(), at = now();
    while (wakes.length && at - wakes[0]! >= HOUR_MS) wakes.shift();
    if (person && asleep && peer && !needsPairing && dial()) {
      if (wakes.length < WAKES_PER_HOUR) {
        wakes.push(at);
        wake = true; wakeUntil = at + WAKE_MS; wakeTries = 0;
        link.wakeLater?.(peer, 0);
        link.setWaking(peer, true);
      } else if (!wakeAgain) waitForWake(peer, at);
    }
    // Background work, or a person's past the wakes an hour allows (tried again as above): a parked link stays parked; it
    // goes with the next "awake".
    if (asleep && !wake) return;
    asleep = false; retryMs = firstRetryMs;
    wakeUp?.();
  };
  /** The wakes of the last hour are used up: the bot is told when, and it is looked at again (at most every `recheckMs`,
   * so a clock that moves on is noticed) until a wake is allowed, while a person's work for the Cloud still waits. */
  function waitForWake(peer: string, at: number): void {
    const ms = wakes[0]! + HOUR_MS - at + 1_000;
    link.wakeLater?.(peer, ms);
    wakeAgain = setTimeout(() => {
      wakeAgain = null;
      if (stopped || !asleep || !link.personWaiting?.(peer)) { link.wakeLater?.(peer, 0); return; }
      const now2 = now();
      while (wakes.length && now2 - wakes[0]! >= HOUR_MS) wakes.shift();
      if (wakes.length < WAKES_PER_HOUR) wanted(true); else waitForWake(peer, now2);
    }, Math.min(ms, recheckMs));
    wakeAgain.unref?.();
  }
  const stopWanted = link.onWanted(wanted);
  /** The Cloud answered that it sleeps, the app's word parks the link, or a wake got no answer: nothing asks it until
   * there is new work for it or the app says it is awake. */
  const park = (peer: string | null) => {
    asleep = true; fresh = true; provedAt = -Infinity; parkedAt = now();
    endWake(peer);
    if (only === undefined) link.setSleeps(true); else link.setSleeps(true, only);
    if (peer) link.setOnline(peer, false);
  };

  /** Security: whether the place at `origin` is the one this link was made with, by its own word without any sign-in.
   * One that answers as another gets nothing of this link until it is paired again; no answer is an error like any. */
  async function sameServer(origin: string): Promise<boolean> {
    const response = await fetchImpl(`${origin}/.well-known/openmausbot/environment`, { redirect: "error", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    const said = response.ok ? (await readBoundedJson(response, JSON_BODY_LIMIT_BYTES).catch(() => null) as { environmentId?: unknown } | null)?.environmentId : undefined;
    if (!response.ok) await response.body?.cancel().catch(() => {});
    if (typeof said !== "string" || !said) throw new Error(`${far} did not say who it is`);
    if (stopped || gated()) throw new Error("the link is held");
    if (said === identity!()) return true;
    changed = needsPairing = true;
    const peer = peerNow();
    if (peer) link.setOnline(peer, false);
    log("bot link: the place at this link's address is not the one it was made with; nothing is sent to it");
    return false;
  }

  async function exchange(target: { origin: string; token: string }, peer: string): Promise<void> {
    // A new session takes everything the Cloud sends again from the start: a Cloud that ended this link and paired it again
    // numbers its frames from one again, and a count kept from before would pass over its hello.
    if (fresh && identity && !(await sameServer(target.origin))) return;
    if (fresh) { link.sessionStarted(peer); ack = 0; }
    const sending = link.outgoing(peer, 0);
    const controller = new AbortController();
    active = controller;
    const timeout = setTimeout(() => controller.abort(), holdMs + 15_000);
    timeout.unref?.();
    const wait = sending.length > 0 || fresh ? 0 : holdMs;
    if (wait > 0) held = controller;
    const foreground = wake || carriesWork(sending);
    if (wake) wakeTries += 1;
    try {
      const response = await fetchImpl(`${target.origin}${SYNC_PATH}`, {
        method: "POST", redirect: "error", cache: "no-store", signal: controller.signal,
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${target.token}`, origin: target.origin, [LEVEL_HEADER]: String(level),
          ...(foreground ? {} : { [BACKGROUND_HEADER]: "1" }) },
        body: JSON.stringify({ fresh, ack, frames: sending.map((entry) => entry.frame), wait }),
      });
      controller.signal.throwIfAborted();
      if (sleeps && response.status === 503 && response.headers.get(POWER_HEADER) === "asleep") {
        await response.body?.cancel();
        park(peer);
        cloudAsleepAt = parkedAt;
        return;
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        needsPairing = true;
        endWake(peer);
        link.setOnline(peer, false);
        return;
      }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`${far} answered ${response.status}`); }
      const data: unknown = await readBoundedJson(response, JSON_BODY_LIMIT_BYTES);
      controller.signal.throwIfAborted();
      const answer = syncAnswer.safeParse(data);
      if (!answer.success) throw new Error(`${far}'s answer did not parse`);
      if (foreground) { provedAt = now(); wake = false; }
      link.outgoing(peer, sending.at(-1)?.seq ?? 0);
      if (answer.data.session !== session) {
        const restarted = session !== "";
        session = answer.data.session; ack = 0;
        if (restarted && !fresh) { fresh = true; return; }
      }
      fresh = false; retryMs = firstRetryMs;
      link.setOnline(peer, true);
      link.setLevel(peer, levelOf(response.headers.get(LEVEL_HEADER)));
      const news = answer.data.frames.filter((entry) => entry.seq > ack);
      link.receive(peer, news.map((entry) => entry.frame));
      ack = Math.max(ack, ...news.map((entry) => entry.seq));
    } catch (error) {
      if (held === controller && controller.signal.aborted && !stopped && !asleep && link.hasOutgoing(peer)) return;
      throw error;
    } finally {
      clearTimeout(timeout);
      if (active === controller) active = null;
      if (held === controller) held = null;
    }
  }

  async function loop(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (!stopped) {
        const target = dial(), peer = peerNow();
        if (!target || !peer || needsPairing) break;
        if (asleep) { await pause(24 * 60 * 60_000); continue; }
        if (wakeOver()) { park(peer); continue; }
        try { await exchange(target, peer); } catch (error) {
          if (stopped) break;
          link.setOnline(peer, false);
          // The Cloud no longer answers, so its last answer proves nothing about now: the app's word governs again.
          fresh = true; provedAt = -Infinity;
          if (wakeOver()) {
            log("bot link: the Cloud did not answer while it was woken for work; it is left asleep until there is new work or the app says it is awake");
            park(peer);
            continue;
          }
          if (!asleep) log(`bot link: ${far} could not be reached (${error instanceof Error ? error.message : String(error)}); trying again in ${Math.round(retryMs / 1000)} s`);
          await pause(retryMs * (0.75 + Math.random() / 2));
          retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
        }
      }
    } finally { running = false; }
  }

  /** One request that says the link is over. True when the Cloud took it, or no longer knows the link. */
  async function bye(ended: Pick<EndedLink, "origin" | "token">): Promise<boolean> {
    try {
      const response = await fetchImpl(`${ended.origin}${SYNC_PATH}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", authorization: `Bearer ${ended.token}`, origin: ended.origin, [BACKGROUND_HEADER]: "1" },
        body: JSON.stringify({ ack: 0, frames: [{ t: "bye" } satisfies Frame], wait: 0 }) });
      await response.body?.cancel();
      return response.ok || response.status === 401 || response.status === 403;
    } catch { return false; }
  }

  const dialer = {
    /** Starts asking, or asks again at once: after turning on, after pairing again, or when the app says the Cloud is
     * awake. `gentle`: this server just started, so the Cloud is left alone until the app says it is awake or there is
     * work for it (it may have gone to sleep, or stopped, since this server last asked). `heardAt`: when the app heard the
     * Admin say it is awake (this computer's clock); a word heard before the link parked starts nothing. */
    start({ gentle = false, heardAt }: { gentle?: boolean; heardAt?: number } = {}): void {
      if (gated()) return;
      if (!stopped && asleep && heardAt !== undefined && heardAt <= parkedAt) {
        log("bot link: the app says the Cloud is awake, but heard it before the Cloud went to sleep; the link stays parked");
        return;
      }
      stopped = false; asleep = gentle && sleeps; needsPairing = changed = false; fresh = true; retryMs = firstRetryMs;
      if (asleep) parkedAt = now();
      endWake(peerNow());
      wakeUp?.();
      void loop();
    },
    /** The app says the Cloud sleeps now: nothing asks it until there is work for it or it is awake again. `heardAt`: when
     * the app first heard that word (this computer's clock). It parks nothing while work a person waits on is waking the
     * Cloud (within the wake's bounds), or when the Cloud has answered such work since: the Admin's word lags the Cloud's. */
    sleep(heardAt?: number): void {
      if (stopped || !sleeps) return;
      if (heardAt === undefined) { log("bot link: the app says the Cloud sleeps without saying when it heard it; the link is left as it is"); return; }
      if ((wake && !wakeOver()) || (heardAt !== undefined && heardAt <= provedAt)) {
        if (staleSaid !== heardAt) log(`bot link: the app says the Cloud sleeps, but it has answered since${wake ? " (waking it for work)" : ""}; the link stays up`);
        staleSaid = heardAt;
        return;
      }
      park(peerNow());
      active?.abort();
    },
    /** Stops asking. `bye`: the link was turned off here, so the Cloud is told once, unless it sleeps. True when it knows. */
    async stop({ bye: tell = false }: { bye?: boolean } = {}): Promise<boolean> {
      const target = dial(), sleeping = asleep;
      stopped = true;
      endWake(peerNow());
      active?.abort();
      wakeUp?.();
      return tell && target !== null && !sleeping ? bye(target) : false;
    },
    /** The app says this link's tunnel is up, and the server behind it is the one it was linked as: it is asked from now on. */
    release(): void { if (tunnel?.() !== true) return; const was = released; released = true; if (!was || stopped) dialer.start(); },
    /** The app says this link's tunnel is down: nothing more is sent to its port, and nothing is said there either. */
    hold(): void {
      if (tunnel?.() !== true) return;
      released = false; stopped = true;
      const peer = peerNow();
      endWake(peer);
      if (peer) link.setOnline(peer, false);
      active?.abort();
      wakeUp?.();
    },
    /** The app says this Cloud is awake: links to it that ended while it could not be told are ended there now. */
    async tellEnded(origin: string): Promise<void> {
      const told: string[] = [];
      for (const ended of link.ended()) if (ended.origin === origin && await bye(ended)) told.push(ended.token);
      if (told.length) link.forgetEnded(told);
    },
    state: () => ({ running: !stopped, asleep, needsPairing, ...(tunnel?.() === true ? { held: !released } : {}), ...(changed ? { changed } : {}), ...(asleep && Number.isFinite(parkedAt) ? { parkedAt } : {}), ...(Number.isFinite(cloudAsleepAt) ? { cloudAsleepAt } : {}),
      ...(Number.isFinite(provedAt) ? { answeredAt: provedAt } : {}) }),
    close(): void { stopped = true; if (wakeAgain) clearTimeout(wakeAgain); active?.abort(); wakeUp?.(); stopListening(); stopWanted(); if (only === undefined) link.setTransfer(null); else link.setTransfer(null, only); },
  };
  return dialer;
}

/** Every dialer of a place: the first link's own (`first`), and one for each other place it asks, kept in `others` by
 * that place's key. */
export function createDialers(link: BotLink, first: Dialer, others = new Map<string, Dialer>(), options: Omit<DialerOptions, "link" | "peer" | "target" | "sleeps"> = {}) {
  /** The dialer that asks `peer`, made when first wanted; null where this place does not ask it. */
  const of = (peer: string): Dialer | null => {
    if (peer === link.cloudPeer()) return first;
    const asked = link.dials().find((one) => one.peer === peer);
    if (!asked) return null;
    let one = others.get(peer);
    if (!one) {
      one = createDialer({ ...options, link, peer, target: () => link.targetOf(peer), sleeps: asked.cloud, tunnel: () => link.dials().some((dialed) => dialed.peer === peer && dialed.tunnel),
        ...(asked.cloud ? {} : { identity: () => link.identityOf(peer) }) });
      others.set(peer, one);
    }
    return one;
  };
  return {
    of,
    /** Dialers whose link ended are closed. */
    tidy(): void { for (const [peer, one] of others) if (link.roleOf(peer) !== "dialer" || peer === link.cloudPeer()) { one.close(); others.delete(peer); } },
    /** Once the server is up: a Cloud is left alone until the app says it is awake, and a place behind an SSH tunnel
     * until the app says that tunnel is up; any other place is asked at once. */
    start(): void { for (const { peer } of link.dials()) of(peer)?.start({ gentle: true }); },
    close(): void { for (const one of others.values()) one.close(); others.clear(); },
  };
}
export type Dialers = ReturnType<typeof createDialers>;
