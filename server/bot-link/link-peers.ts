// The places a link joins: its record of them on disk, each one's session while it lasts, and their bots.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { foldName } from "../peer-delivery.ts";
import { isIdStart } from "../peer-roster.ts";
import { endedSchema, readState, storedState, type EndedLink, type LinkState, type Role } from "./link-state.ts";
import { EXCHANGE_BYTES, LINK_EXPIRES_MS, isLinkedId, linkedId, parseLinked, type LinkedBot, type Numbered, type PlaceKind } from "./protocol.ts";

const FILE = "bot-link.json";
const ENDED_FILE = "bot-link-ended.json";
export const DAY_MS = 24 * 60 * 60_000;
/** A result the requester has is kept this long, so the same hand-off sent again after a restart is answered from it. */
const KEEP_ACKED_MS = 7 * DAY_MS;
/** One never acknowledged is kept as long as the runtime keeps its row. */
const KEEP_RESULTS_MS = 30 * DAY_MS;
const KEEP_THREADS_MS = 30 * DAY_MS;
/** Kept for each place apart, so one place's records never push out another's. */
export const PEER_RECORDS_MAX = 1_000;
/** How often a place's last contact is written down. */
const SEEN_WRITE_MS = 60 * 60_000;

export interface LocalBot { id: string; name: string; color?: string; hidden?: boolean; title?: string; description?: string; movedTo?: unknown;
  mascotBody?: string | null; mascotFaceColor?: string | null; mascotBodyColor?: string | null; mascotMaterial?: string | null; chiefOfStaff?: boolean; threadId?: string }
/** A bot that moved to another place for good leaves a hidden stub here; one still moving is here and says so. */
export const movedAway = (bot: LocalBot) => (bot.movedTo as { state?: unknown } | null | undefined)?.state === "moved";

export type Remote = { peer: string; bot: LinkedBot };
/** `level`: what that place's version reads (protocol.ts), as it last said (1 until it has). `told`: the level its last hello was made
 * for, and `bots` the list it carried. */
type Live = { online: boolean; seq: number; outbox: Numbered[]; level: number; told?: number; bots?: string };

/** `environmentId`: this place's identity, which a record it reads must be its own (link-state.ts readState). */
export function createLinkPeers(deps: { dataDir: string; environmentId?: string; now(): number; log(line: string): void; kick(): void; bots(): readonly LocalBot[]; state(): LinkState | null }) {
  const { now, log } = deps;
  const file = join(deps.dataDir, FILE), endedFile = join(deps.dataDir, ENDED_FILE);
  const live = new Map<string, Live>();
  /** Places asleep that this computer is waking for work a person waits on (the dialer says so; never persisted). */
  const waking = new Set<string>();
  /** What each bot of another place was called when work went to it: kept so a hand-off that ends after the link went
   * still names its bot. */
  const namedHere = new Map<string, string>();

  function load(): LinkState | null {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
    const state = readState(raw, deps.environmentId), whole = readState(raw);
    if (whole && (!state || Object.keys(state.peers).length !== Object.keys(whole.peers).length)) log("bot link: its record names this place as another (a copy of another place's folder came here), so that part is not used");
    return state;
  }
  const save = () => { const state = deps.state(); if (state) writeFileAtomic(file, JSON.stringify(storedState(state)), { mode: 0o600 }); };
  /** Which side this place is of its link with `peer`: each link has its own. */
  const roleOf = (peer: string): Role | null => { const state = deps.state(), known = state?.peers[peer]; return state && known ? known.link?.role ?? state.role : null; };
  /** Where this place asks `peer`, and as whom; null where `peer` asks this place. */
  const targetOf = (peer: string): { origin: string; token: string } | null => {
    const state = deps.state(), known = state?.peers[peer];
    if (!state || !known || roleOf(peer) !== "dialer") return null;
    const { origin, token } = known.link ?? state;
    return origin && token ? { origin, token } : null;
  };
  /** Security: what `peer` is comes from this place's own record of the link, never from what that place says of itself. */
  const kindOf = (peer: string): PlaceKind => deps.state()?.peers[peer]?.kind ?? (roleOf(peer) === "dialer" ? "cloud" : "computer");
  const peersAs = (role: Role): string[] => Object.keys(deps.state()?.peers ?? {}).filter((peer) => roleOf(peer) === role);
  const removeRecord = () => { try { rmSync(file, { force: true }); } catch (error) { log(`bot link: its record was not removed (${String(error)})`); } };
  const linkOf = (peer: string): Live => { let one = live.get(peer); if (!one) { one = { online: false, seq: 0, outbox: [], level: deps.state()?.peers[peer]?.level ?? 1 }; live.set(peer, one); } return one; };
  const isOnline = (peer: string) => live.get(peer)?.online === true;
  const placeName = (peer: string) => deps.state()?.peers[peer]?.place.name ?? "the other place";

  function setOnline(peer: string, next: boolean): void {
    const peerState = deps.state()?.peers[peer];
    if (!peerState) return;
    if (next) waking.delete(peer);
    if (next && now() - peerState.seenAt > SEEN_WRITE_MS) { peerState.seenAt = now(); save(); }
    const one = linkOf(peer);
    if (one.online === next) return;
    one.online = next;
    deps.kick();
  }

  /** A far bot's name and place, as the last time it was known (`namedHere`), so work that ends after its link went names it. */
  const farName = (linked: string) => { const remote = remoteOf(linked); if (remote) namedHere.set(linked, `${remote.bot.name} (${placeName(remote.peer)})`); return namedHere.get(linked) ?? "Teammate"; };
  const remoteOf = (linked: string): Remote | undefined => {
    const address = parseLinked(linked), bot = address ? deps.state()?.peers[address.peer]?.bots.find((one) => one.id === address.botId) : undefined;
    return address && bot ? { peer: address.peer, bot } : undefined;
  };
  /** The bot of another place `raw` names: by its address here, or by a name no bot here has and only one bot elsewhere has.
   * A bot's id here, in any case, or the start of one (8+ characters), stays with the local resolver, so a bot elsewhere
   * named after it never takes that bot's work or its files. */
  function resolve(raw: string): Remote | undefined {
    const matches = candidates(raw), awake = matches.length > 1 ? matches.filter((remote) => !remote.bot.paused) : matches;
    return awake.length === 1 ? awake[0] : undefined;
  }
  /** Every bot of another place `raw` could name, by the rules of `resolve`: one is that bot, more say nothing. */
  function candidates(raw: string, localNameAllowed?: (id: string) => boolean): Remote[] {
    const state = deps.state();
    if (!state) return [];
    const wanted = raw.trim(), lower = wanted.toLowerCase();
    // A bot that moved away is named by its own id still: that is the bot of the place it moved to, never its stub here.
    const stub = deps.bots().find((bot) => movedAway(bot) && bot.id.toLowerCase() === lower);
    if (stub) return Object.entries(state.peers).flatMap(([peer, known]) => known.bots.filter((bot) => bot.id === stub.id).map((bot) => ({ peer, bot })));
    const local = deps.bots().filter((bot) => !movedAway(bot));
    if (local.some((bot) => bot.id.toLowerCase() === lower)) return [];
    if (isLinkedId(wanted)) { const remote = remoteOf(wanted); return remote ? [remote] : []; }
    if (isIdStart(wanted) && local.some((bot) => bot.id.toLowerCase().startsWith(lower))) return [];
    const named = foldName(wanted);
    if (!named || local.some((bot) => !bot.hidden && foldName(bot.name) === named && (!localNameAllowed || localNameAllowed(bot.id)))) return [];
    return Object.entries(state.peers).flatMap(([peer, known]) => known.bots.filter((bot) => foldName(bot.name) === named).map((bot) => ({ peer, bot })));
  }
  /** A name more than one bot of the other places has (and no bot here): which one is meant, by its address. */
  function sharedName(raw: string): string | null {
    // A bot its place paused would refuse the work, so it is no choice to offer.
    const matches = candidates(raw).filter((remote) => !remote.bot.paused);
    if (matches.length < 2) return null;
    const listed = matches.slice(0, 12).map((remote) => `${remote.bot.name} on ${placeName(remote.peer)} (id ${linkedId(remote.peer, remote.bot.id)})`).join("; ");
    return `${matches.length} bots of the person's other places are named "${raw.trim().slice(0, 120)}", so nothing was sent: ${listed}${matches.length > 12 ? `; and ${matches.length - 12} more` : ""}. Send it again with the id of the one you mean.`;
  }

  function prune(): void {
    const state = deps.state();
    if (!state) return;
    const at = now();
    let dropped = false;
    for (const [id, work] of Object.entries(state.work)) {
      if (work.done && (work.ackedAt !== undefined ? at - work.ackedAt > KEEP_ACKED_MS : at - work.at > KEEP_RESULTS_MS)) { delete state.work[id]; dropped = true; }
    }
    for (const [key, thread] of Object.entries(state.threads)) if (at - thread.at > KEEP_THREADS_MS) { delete state.threads[key]; dropped = true; }
    const oldest = <T extends { at: number }>(records: Record<string, T>, peerOf: (id: string, record: T) => string, keep: (record: T) => boolean) => {
      const byPeer = new Map<string, Array<[string, T]>>();
      for (const entry of Object.entries(records)) { const peer = peerOf(...entry); byPeer.set(peer, [...(byPeer.get(peer) ?? []), entry]); }
      for (const mine of byPeer.values()) {
        const extra = mine.length - PEER_RECORDS_MAX;
        if (extra <= 0) continue;
        for (const [id] of mine.filter(([, record]) => !keep(record)).sort(([, a], [, b]) => a.at - b.at).slice(0, extra)) { delete records[id]; dropped = true; }
      }
    };
    oldest(state.work, (_id, work) => work.peer, (work) => !work.done);
    oldest(state.threads, (key) => key.slice(0, key.indexOf(":")), () => false);
    if (dropped) save();
  }

  function readEnded(): EndedLink[] {
    try { const parsed = endedSchema.safeParse(JSON.parse(readFileSync(endedFile, "utf8"))); return parsed.success ? parsed.data.filter((one) => now() - one.at <= LINK_EXPIRES_MS) : []; } catch { return []; }
  }
  function writeEnded(ended: EndedLink[]): void {
    if (ended.length === 0) { rmSync(endedFile, { force: true }); return; }
    writeFileAtomic(endedFile, JSON.stringify(ended.slice(-10)), { mode: 0o600 });
  }

  return {
    load, save, removeRecord, roleOf, targetOf, kindOf, peersAs, live, waking, linkOf, isOnline, placeName, setOnline, farName, remoteOf, resolve, candidates, sharedName, prune, readEnded, writeEnded,
    /** What a bot that named no bot here or there is told past "no such bot" while the link is on: the other places' bots
     * it can reach through the link, each by the id that reaches it. */
    reachableElsewhere(): string {
      const state = deps.state();
      if (!state) return "";
      const far = Object.entries(state.peers).flatMap(([peer, known]) => known.bots.filter((bot) => !bot.paused).map((bot) => ({ peer, bot })));
      const places = [...new Set(Object.keys(state.peers).map(placeName))].join(", ");
      if (!far.length) return `This place is linked to ${places}, but no bot there can be reached through the link now.`;
      const listed = far.slice(0, 12).map(({ peer, bot }) => `${bot.name} on ${placeName(peer)} (id ${linkedId(peer, bot.id)})`).join(", ");
      return `Through the link to ${places} you can also reach: ${listed}${far.length > 12 ? `, and ${far.length - 12} more` : ""}.`;
    },
    /** Other places' bots as list_bots names them. */
    agents: () => Object.entries(deps.state()?.peers ?? {}).flatMap(([peer, known]) => known.bots.map((bot) => ({ id: linkedId(peer, bot.id), name: bot.name, section: "", model: bot.model ?? "", busy: false,
      status: isOnline(peer) ? "linked" : "offline", statusText: isOnline(peer) ? `on ${known.place.name}` : waking.has(peer) ? `on ${known.place.name}, waking up now: work for it is delivered as soon as it answers` : `on ${known.place.name}, offline now: work for it waits until it is back`,
      title: bot.title || undefined, description: bot.description || undefined }))),
    /** What waits to go to a place, after `ack` (frames up to it were taken and are dropped), as much as one exchange carries. */
    outgoing(peer: string, ack: number): Numbered[] {
      const one = live.get(peer);
      if (!one) return [];
      one.outbox = one.outbox.filter((entry) => entry.seq > ack);
      const taken: Numbered[] = [];
      let bytes = 0;
      for (const entry of one.outbox) {
        bytes += Buffer.byteLength(JSON.stringify(entry.frame), "utf8");
        if (taken.length > 0 && (bytes > EXCHANGE_BYTES || taken.length >= 500)) break;
        taken.push(entry);
      }
      return taken;
    },
    hasOutgoing: (peer: string, ack = 0) => live.get(peer)?.outbox.some((entry) => entry.seq > ack) === true,
  };
}
