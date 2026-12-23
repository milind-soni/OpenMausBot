// The link between a person's own computers and their own Cloud, so the bots of each work together as bots of one place
// do. A computer's server asks the Cloud (server/bot-link/dial.ts, a home computer has no address to be reached at) and
// both directions travel over that one standing exchange. Nothing here runs until the person turns the link on: without
// its state file no frame is sent, taken or acted on.
//
// A place holds several links at once, each with its own side: it asks some places (a computer its Cloud and its own
// servers, a server its Cloud) and is asked by others (link-state.ts). A bot of another place is a teammate
// addressed as `link-<that place's key>-<its id there>`. Work handed to one is an assignment in this place's runtime
// whose turn the other place runs: `run` sends the hand-off and resolves with its result. The working side takes a
// hand-off once per assignment id, runs it as work of its own bot, and keeps its result until the requester has it. A
// hand-off, its result and its stop go only to the place they belong to.
//
// Security: the link joins only servers the same person signs in to as owner (server/routes/bot-link.ts), and work that
// crosses it counts as the person's own, as it does between two bots of one place. What arriving work may do depends on
// what the receiving place is and which place sent it (server/bot-link/far-side.ts): a computer confines work from every
// other place unless that place has the person's commands grant there; a server or a Cloud runs its person's computer's
// work at the bot's own level and confines another server's or Cloud's unless the person let that place run commands
// there. A confined turn, and any turn that what a far room member wrote started, runs in its thread's own scratch
// folder with no shell, computer use, browser, phones, own MCP servers, Data tools or reads outside that folder;
// connected apps and Email only read; it writes no memory, schedules nothing, changes no setting, answers nothing for
// the person and leaves no words in another conversation; an engine that can't be held to that refuses it.
//
// What is sent: work that came in from one place never goes on to another, where it would arrive as this place's own.
// Only work whose lineage started with the person is sent (`lineage`, owner-lineage.ts), and briefs and results cross
// with the secrets in them masked, which the words themselves then say. Still open: what comes back (results, files, a far member's line in a room) is read by the person's own
// turns at their level, and a grant is read when each turn starts. Turning the link off on the computer ends all of it.
import type { CoordinateBotsCall, Coordinator, CoordinatorHost, HandoffView, HostTurnResult } from "../coordinator.ts";
import type { PassedFile } from "../host/handoff-files.ts";
import { foldName, withTargetsHere, type CoordinateResult, type PeerDeliveryReceipt } from "../peer-delivery.ts";
import { isIdStart } from "../peer-roster.ts";
import type { Level } from "../runtime/types.ts";
import { redactSecretsInText } from "../redact.ts";
import { receiveFrames } from "./ack-batch.ts"; import { bothPlaces } from "./both-places.ts";
import { FAR_ROOT_ID, farRoot, farRootPeer } from "./far-side.ts";
import { LINK_NOT_PASSED_ON, type OwnerLineage } from "./owner-lineage.ts";
import { armBackground, BACKGROUND_WAIT_MS, backgroundWaitNote, cloudUnreachableTooLong, neverSent } from "./away.ts";
import { FILE_TRIES, createLinkFiles, isGone, metaOf, said } from "./link-files.ts";
import { DAY_MS, createLinkPeers, movedAway, type LocalBot, type Remote } from "./link-peers.ts";
import type { FileTransfer } from "./link-files.ts";
import type { LinkState, Work } from "./link-state.ts";
import { BRIEF_MAX, CLOUD_PEERS_MAX, FILES_MAX, LINK_EXPIRES_MS, PEERS_MAX, handoffOfRoot, isLinkedId, linkRoot, linkedId, parseLinked, peerKey,
  type FileWay, type Frame, type HandoffFrame, type LinkedBot, type Place, type PlaceKind, type ResultFrame } from "./protocol.ts";

/** While a hand-off runs in a place that is connected, its node is told it is alive this often; that place's own clocks
 * bound the work. While that place cannot be reached the node is held as `away` instead. */
const ALIVE_EVERY_MS = 60_000;
const STOPPED = "Coordinated work was stopped";
const OFF_STOP = "The link to the person's other place was turned off, so this work was stopped.";
/** This place's bots changed: the other places hear the new list once changes settle, so a burst of them is one hello. */
const TELL_AFTER_MS = 250;
/** Under changes that do not stop, the other places still hear at least this often. */
const TELL_WITHIN_MS = 1_500;
const GONE = "The result is no longer kept.";
/** Said in words that crossed with a secret masked, and to the bot that sent them. */
const MASKED = "(Something here read as a secret, so it was masked before this crossed to the other place.)";
const MASKED_TOLD = "Something in it read as a secret (a key, a token, a password), so it was masked before it was sent: the other place did not get it. If the work needs it, say so to the person.";

export type { EndedLink, LinkState } from "./link-state.ts";
export { SPOOL_KEEP_MS, SPOOL_MAX_BYTES, type FileTransfer } from "./link-files.ts";

export interface BotLinkDeps {
  dataDir: string;
  /** This place's identity: a record on disk that another place wrote, or that links this place to itself, is not used. */
  environmentId?: string;
  /** What this place is: said to the places it links (which decide nothing by it), and how many may ask it. */
  kind?: PlaceKind;
  /** As much as one place's crossing files may wait at (link-files.ts SPOOL_MAX_BYTES). */
  spoolMaxBytes?: number;
  /** The first wait before a file that could not cross is tried again (link-files.ts FILE_RETRY_MS; tests). */
  fileRetryMs?: number;
  coordinator(): Coordinator;
  bots(): readonly LocalBot[];
  bot(id: string): LocalBot | null | undefined;
  /** Why this bot takes no work now (it moved away, it is paused), or null. */
  refusal?(bot: LocalBot): string | null;
  /** Why this bot cannot take work from the other place now, though it takes other work (its engine cannot be held to
   * what work from `peer` may do here): asked only as a hand-off arrives, never part of what the other places are told. */
  acceptRefusal?(bot: LocalBot, peer: string): string | null;
  model?(bot: LocalBot): string | undefined;
  level(bot: LocalBot): Level;
  /** Opens the thread another place's work runs in, and returns its id. */
  openThread(bot: LocalBot, title: string, opener: { botId: string; name: string; threadId: string }, brief: string): string | undefined;
  hasThread(botId: string, threadId: string): boolean;
  /** Work from the other place reached `botId`'s thread `threadId`: its main chat may say so (server/host/handed-line.ts). */
  handed?(input: { botId: string; threadId: string; from: { botId: string; name: string }; text: string }): void;
  personName(threadId: string): string | undefined;
  /** "Sent to …" in the requester's conversation. */
  sentRow(input: { sender: LocalBot; threadId: string; recipient: { id: string; name: string }; workThreadId: string; nodeId: string; reason?: string; doneWhen?: string;
    /** The room the sender speaks in: the bot of the other place is not in it, so it got the work directly. */ roomId?: string }): void;
  /** The files that travel with hand-offs (server/host/handoff-files.ts). Absent: files do not cross. */
  files?: {
    /** What this assignment carries one way, in the attachment store. */
    carried(assignmentId: string, way: FileWay): readonly PassedFile[];
    /** Bytes that crossed, at these paths, into the attachment store under attach_file's own type and size rules. */
    store(files: ReadonlyArray<{ path: string; name: string }>): Promise<PassedFile[]>;
    /** Keeps them on the assignment, so they reach the receiving conversation's inbox as any passed file does. */
    crossed(assignmentId: string, way: FileWay, from: { botId: string; name: string }, files: readonly PassedFile[]): void;
  };
  /** The teammate's result in the requester's conversation. */
  resultRow(parent: HandoffView, child: HandoffView, name: string): void;
  /** The turns of a room member that lives in another place (server/host/bot-link-rooms.ts). Such a turn is a hand-off
   * like any other: sent once, queued while that place is away, stopped with the room. Absent: no room has such a member. */
  rooms?: {
    /** For a room turn, what its hand-off says, worked out as it is sent so that it holds everything said in the room up
     * to then: who asks (the room), the words, and the person. Undefined: `node` is not a room turn. */
    brief(node: HandoffView): { from: { botId: string; name: string }; text: string; person?: string } | undefined;
    /** Why a room turn that waited can no longer go (the room or the thread is gone, the bot left it), or undefined. */
    problem(node: HandoffView): string | undefined;
    /** A room turn ended: its answer is the member's line in the room. True when `child` was a room turn. */
    reply(child: HandoffView, parent: HandoffView | undefined, name: string): boolean;
    /** Whether that bot of another place is a member of this room. */
    member(groupId: string, linked: string): boolean;
    /** On the Cloud: a computer's link ended for good, because it did not connect for the link's whole term. */
    expired?(peer: string, placeName: string): void;
  };
  /** The coordinator should look again: a place came back, or went. */
  kick(): void;
  /** The other places' bots changed: one came, went or changed, or a place was linked or unlinked. */
  directoryChanged?(): void;
  /** On the Cloud: ends the session a computer's link used. */
  revoke?(sessionId: string): void;
  now?: () => number;
  /** On a computer: how long work no person waits on waits for a Cloud that cannot be reached (away.ts). */
  backgroundWaitMs?: number;
  log?(line: string): void;
  /** How long after the last change to this place's bots the other places are told (TELL_AFTER_MS), and the longest a
   * change waits while more keep coming (TELL_WITHIN_MS). */
  tellAfterMs?: number;
  tellWithinMs?: number;
  /** The person paused this bot, or the plan keeps it asleep: it takes no work now. */
  paused?(bot: LocalBot): boolean;
  /** What is kept from crossing because someone but the person started it (owner-lineage.ts). Absent: nothing is. */
  lineage?: Pick<OwnerLineage, "recorded">;
  /** Optional RBAC peer allowlist check for `(fromBotId, targetId, threadId, sessionRole)`. */
  peerAllowed?(fromBotId: string, targetId: string, threadId?: string, sessionRole?: string): boolean;
  /** A place was linked, or linked again. */
  linked?(peer: string): void;
}

export interface LinkPeerAsker {
  botId: string;
  threadId?: string;
  peerAllowed?(fromBotId: string, targetId: string, threadId?: string, sessionRole?: string): boolean;
}

export interface CoordinateContext {
  sender: LocalBot;
  address: { groupId?: string; threadId: string; botId: string };
  generation: string;
  parentId?: string;
  /** The caller is not one of this place's own turns. */
  external: boolean;
  /** Why this conversation may not hand work on at all (it left its room, its task is gone), as for any hand-off. */
  problem?: string;
  /** Security: why this conversation's work is not sent to another place (owner-lineage.ts `turn`), or null. */
  notOwners?: string | null;
  /** Optional RBAC peer allowlist check for `(fromBotId, targetId, threadId, sessionRole)`. */
  peerAllowed?(fromBotId: string, targetId: string, threadId?: string, sessionRole?: string): boolean;
  handed(nodeId: string): void;
}

export type BotLink = ReturnType<typeof createBotLink>;

export function createBotLink(deps: BotLinkDeps) {
  const now = deps.now ?? Date.now;
  const backgroundWait = deps.backgroundWaitMs ?? BACKGROUND_WAIT_MS;
  /** A computer's own word, from its dialer, that the Cloud was woken too often this hour for work a person waits on: until when. */
  const wakeLater = new Map<string, number>();
  const log = deps.log ?? (() => {});
  const table = createLinkPeers({ dataDir: deps.dataDir, ...(deps.environmentId ? { environmentId: deps.environmentId } : {}), now, log, kick: () => deps.kick(), bots: () => deps.bots(), state: () => state });
  const { save, roleOf, targetOf, kindOf, peersAs, live, waking, linkOf, isOnline, placeName, setOnline, farName, remoteOf, resolve, candidates, sharedName, prune, readEnded, writeEnded } = table;
  let state: LinkState | null = table.load();
  /** How files cross to each place this one asks, by its key; "" is the first link's. */
  const transfers = new Map<string, FileTransfer>();
  const spool = createLinkFiles({ dataDir: deps.dataDir, now, on: () => state !== null, dialer: (peer) => roleOf(peer) === "dialer", files: () => deps.files, ...(deps.spoolMaxBytes ? { maxBytes: deps.spoolMaxBytes } : {}), ...(deps.fileRetryMs ? { retryMs: deps.fileRetryMs } : {}),
    // Security: a link of its own never falls back to the first link's transfer, which would send its files to another place.
    transfer: (peer) => transfers.get(peer) ?? (state?.peers[peer] && !state.peers[peer]!.link ? transfers.get("") ?? null : null) });
  const { retryLater, settled, carry, fetched, sweep, unspool } = spool;

  const outboundListeners = new Set<(peer: string) => void>();
  /** `person`: the work traces to a person's own line, so they wait on it (dial.ts may wake a sleeping Cloud for it).
   * `peer`: the place it is for; none named means any. */
  const wantedListeners = new Set<(person: boolean, peer?: string) => void>();
  /** Hand-offs this side sent whose result has not come back. */
  type Pending = { peer: string; frame: HandoffFrame; files: readonly PassedFile[]; settle(result: HostTurnResult): void; threadId: string; cancelled: boolean; busy?: boolean; tries: number };
  const pending = new Map<string, Pending>();
  /** Hand-offs whose result came: the rest that end here (cut by restarts, refused, stopped) are stopped where they run. */
  const resulted = new Set<string>();
  let alive: NodeJS.Timeout | undefined;
  /** A change to this place's bots waits here to be told, since `tellingSince`. */
  let telling: NodeJS.Timeout | undefined, tellingSince = 0;
  /** Hand-offs whose files are being taken in, and results whose files are being sent: one at a time each. */
  const accepting = new Set<string>(), resultsGoing = new Set<string>();
  const directory = (): LinkedBot[] => deps.bots().filter((bot) => !bot.hidden && !movedAway(bot) && /^[\w-]{1,128}$/u.test(bot.id)).map((bot) => ({
    id: bot.id, name: bot.name, ...(bot.title ? { title: bot.title.slice(0, 200) } : {}), ...(bot.description ? { description: bot.description.slice(0, 400) } : {}),
    ...(deps.model?.(bot) ? { model: deps.model(bot)!.slice(0, 200) } : {}), level: deps.level(bot),
    ...(bot.color ? { color: bot.color.slice(0, 64) } : {}), ...(bot.mascotBody ? { mascotBody: bot.mascotBody.slice(0, 64) } : {}), ...(bot.mascotFaceColor ? { mascotFaceColor: bot.mascotFaceColor.slice(0, 64) } : {}),
    ...(bot.mascotBodyColor ? { mascotBodyColor: bot.mascotBodyColor.slice(0, 64) } : {}), ...(bot.mascotMaterial ? { mascotMaterial: bot.mascotMaterial.slice(0, 64) } : {}),
    ...(bot.chiefOfStaff ? { chief: true } : {}), ...(bot.threadId ? { threadId: bot.threadId } : {}),
    ...(deps.paused?.(bot) || deps.refusal?.(bot) ? { paused: true } : {}),
  })).slice(0, 500);

  function send(peer: string, frame: Frame): void {
    if (!state?.peers[peer]) return;
    const one = linkOf(peer);
    one.outbox.push({ seq: ++one.seq, frame });
    for (const listener of outboundListeners) listener(peer);
  }
  /** A place on the first version takes a hello only with the fields that version knows. */
  const basic = ({ id, name, title, description, model, level }: LinkedBot): LinkedBot => ({ id, name, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(model ? { model } : {}), ...(level ? { level } : {}) });
  const hello = (peer: string, bots = directory()) => {
    if (!state) return;
    const one = linkOf(peer);
    one.bots = JSON.stringify(bots);
    one.told = one.level;
    // A hello not yet taken says less than this one: only the newest goes.
    one.outbox = one.outbox.filter((entry) => entry.frame.t !== "hello");
    send(peer, { t: "hello", place: one.level >= 3 && deps.kind ? { ...state.self, kind: deps.kind } : state.self, bots: one.level >= 2 ? bots : bots.map(basic) });
  };
  /** Each place that was told this place's bots and now holds another list hears the new one. A place not yet in a session
   * hears it when its session starts, and one that is away when it is back. */
  const tellBots = () => {
    telling = undefined;
    if (!state) return;
    const bots = directory(), listed = JSON.stringify(bots);
    for (const peer of Object.keys(state.peers)) { const one = live.get(peer); if (one?.bots !== undefined && one.bots !== listed) hello(peer, bots); }
  };

  /** `person`: work a person waits on (it may wake a sleeping Cloud); other work never wakes it, and may be given up. */
  const offlineNote = (peer: string, person = true) => waking.has(peer) ? wakingNote(peer)
    : roleOf(peer) === "dialer" && !person ? backgroundWaitNote(placeName(peer), backgroundWait)
    : roleOf(peer) === "dialer" && (wakeLater.get(peer) ?? 0) > now() ? `${placeName(peer)} was woken for work several times in the last hour already, so this waits and is sent by itself when it may be woken again, in about ${Math.max(1, Math.ceil(((wakeLater.get(peer) ?? 0) - now()) / 60_000))} minutes, or sooner if it wakes`
    : `${placeName(peer)} is offline now (off, asleep or not connected), so this waits and is delivered when it is back`;
  const wakingNote = (peer: string) => `${placeName(peer)} was asleep and is waking up for this now, so this is delivered as soon as it answers`;

  function keepAlive(): void {
    if (pending.size === 0) { if (alive) { clearInterval(alive); alive = undefined; } return; }
    if (alive) return;
    alive = setInterval(() => { for (const entry of pending.values()) if (!entry.cancelled && isOnline(entry.peer)) deps.coordinator().progress(entry.threadId); }, ALIVE_EVERY_MS);
    alive.unref?.();
  }

  /** Words as they cross: secrets in them are masked first and the words say so; then they are cut to what a frame
   * carries (a frame over its size is dropped whole by the place that reads it). */
  const crossing = (text: string, max: number, says = true): string => {
    const masked = redactSecretsInText(text);
    return masked === text || !says ? masked.slice(0, max) : `${masked.slice(0, max - MASKED.length - 2)}\n\n${MASKED}`;
  };
  /** The place work running here under `rootId` came from, by this place's own records; undefined for its own work. */
  const cameFrom = (rootId: string): string | undefined => (farRoot(rootId) ? state?.work[handoffOfRoot(rootId)]?.peer ?? farRootPeer(rootId) ?? "" : undefined);
  /** Security: work that came in from one place goes on only to that place. Sent to another it would arrive as this
   * place's own work, at whatever that place lets this one do. Why not, or null. */
  const staysHere = (rootId: string, to: string): string | null => {
    // With one link there is no other place: what came over it only ever goes back over it.
    if (Object.keys(state?.peers ?? {}).length < 2) return null;
    const from = cameFrom(rootId);
    return from !== undefined && from !== to ? LINK_NOT_PASSED_ON : null;
  };

  /** The requester's side of one hand-off: sent now and again at every new session until its result is here. */
  function runRemote(node: HandoffView, signal: AbortSignal): Promise<HostTurnResult> {
    const coordinator = deps.coordinator();
    const address = parseLinked(node.botId)!;
    farName(node.botId);
    const parent = node.parentId ? coordinator.node(node.parentId) : undefined;
    const sender = parent ? deps.bot(parent.botId) : undefined;
    const record = coordinator.status(node.id)?.assignment;
    const origin = record?.origin;
    // Security: every hand-off leaves through here, whoever queued it (a bot's call, a room's turn), so this is where
    // work that is not the person's own, or that came in from a third place, is kept from going.
    const stays = staysHere(node.rootId, address.peer) ?? deps.lineage?.recorded(origin?.source, coordinator.node(node.rootId)?.threadId) ?? null;
    if (stays) { resulted.add(node.id); return Promise.resolve({ ok: false, text: stays }); }
    const frame: HandoffFrame = {
      t: "handoff", id: node.id, to: address.botId,
      from: { botId: parent?.botId ?? "unknown", name: (sender?.name ?? "Teammate").slice(0, 120), threadId: parent?.threadId ?? node.threadId },
      thread: node.threadId, text: crossing(node.text, BRIEF_MAX), mode: node.mode,
      origin: { kind: origin?.kind ?? "outside", ...(origin?.kind === "person" && origin.quote ? { quote: crossing(origin.quote, 2_000, false) } : {}) },
      ...(parent && deps.personName(parent.threadId) ? { person: deps.personName(parent.threadId)!.slice(0, 120) } : {}),
      ...(record?.doneWhen ? { doneWhen: crossing(record.doneWhen, 2_000) } : {}),
    };
    const room = deps.rooms?.brief(node);
    if (room) {
      frame.from = { botId: room.from.botId.slice(0, 200), name: room.from.name.trim().slice(0, 120) || "Room", threadId: frame.from.threadId };
      frame.text = crossing(room.text, BRIEF_MAX);
      if (room.person) frame.person = room.person.slice(0, 120); else delete frame.person;
    }
    const files = deps.files?.carried(node.id, "sent") ?? [];
    if (files.length) frame.files = metaOf(files);
    return new Promise<HostTurnResult>((settle) => {
      const entry: Pending = { peer: address.peer, frame, files, settle, threadId: node.threadId, cancelled: false, tries: 0 };
      const abort = () => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        send(entry.peer, { t: "cancel", id: node.id });
        settle({ ok: false, text: STOPPED });
      };
      pending.set(node.id, entry);
      keepAlive();
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      dispatch(entry);
    });
  }
  /** Sends a hand-off, its files first where a computer sends them. Files that could not go yet are tried again on a
   * timer and with the next session; ones the Cloud refuses three times end the hand-off with the reason. */
  function dispatch(entry: Pending): void {
    const id = entry.frame.id, mine = () => !entry.cancelled && pending.get(id) === entry;
    if (!mine()) return;
    if (!entry.files.length || roleOf(entry.peer) !== "dialer") { send(entry.peer, entry.frame); return; }
    if (entry.busy) return;
    entry.busy = true;
    carry(entry.peer, id, "sent", entry.files).then(() => { settled(`out:${id}`); if (mine()) send(entry.peer, entry.frame); }, (error) => {
      log(`bot link: the files of ${id} did not go (${said(error)})`);
      if (!mine()) return;
      if (!isGone(error) || (entry.tries += 1) < FILE_TRIES) { retryLater(`out:${id}`, () => dispatch(entry)); return; }
      settled(`out:${id}`);
      pending.delete(id);
      resulted.add(id);
      keepAlive();
      entry.settle({ ok: false, text: `Its files could not be sent to ${placeName(entry.peer)} (${said(error)}), so the work was not started there.` });
    }).finally(() => { entry.busy = false; });
  }

  /** A kept result as the frame its requester gets: the words come from the runtime's own row of the work. */
  function resultFrame(id: string, work: Work): ResultFrame | null {
    if (!work.done) return null;
    const text = work.done.text ?? (work.child ? deps.coordinator().status(work.child)?.assignment.result : undefined) ?? (work.done.ok ? GONE : "");
    return { t: "result", id, ok: work.done.ok, text: crossing(text, 200_000), ...(work.done.outcome ? { outcome: work.done.outcome } : {}) };
  }
  /** The files a finished assignment here returns to its requester. */
  const returned = (work: Work): readonly PassedFile[] => (work.done?.ok && work.child && work.ackedAt === undefined ? deps.files?.carried(work.child, "returned") ?? [] : []);
  /** Sends a kept result, the files it returns first where a computer sends them. */
  function dispatchResult(id: string): void {
    const work = state?.work[id], frame = work ? resultFrame(id, work) : null;
    if (!work || !frame) return;
    const files = returned(work);
    if (!files.length) { send(work.peer, frame); return; }
    const withFiles: ResultFrame = { ...frame, files: metaOf(files) };
    if (roleOf(work.peer) !== "dialer") { send(work.peer, withFiles); return; }
    if (resultsGoing.has(id)) return;
    resultsGoing.add(id);
    carry(work.peer, id, "returned", files).then(() => { settled(`back:${id}`); send(work.peer, withFiles); }, (error) => {
      log(`bot link: the files of ${id}'s result did not go (${said(error)})`);
      if (isGone(error)) { settled(`back:${id}`); send(work.peer, { ...frame, text: `${frame.text}\n\n(The files it attached could not be sent across.)` }); }
      else retryLater(`back:${id}`, () => dispatchResult(id));
    }).finally(() => { resultsGoing.delete(id); });
  }

  /** The work ended here. `text` only when no assignment of this place holds the words. */
  function recordResult(id: string, result: { ok: boolean; outcome?: string; text?: string }, childId?: string): void {
    if (!state) return;
    const work = state.work[id];
    if (!work || work.done) return;
    if (childId) work.child = childId;
    work.done = { ok: result.ok, ...(result.outcome ? { outcome: result.outcome } : {}), ...(result.text !== undefined ? { text: result.text.slice(0, 2_000) } : {}) };
    save();
    dispatchResult(id);
  }

  /** The working side of one hand-off. A second arrival of the same id starts nothing: it is answered from the record. */
  function accept(peer: string, frame: HandoffFrame): void {
    if (!state) return;
    // Security: an id that reads as one of this place's own roots for far work would be taken for another place's.
    if (FAR_ROOT_ID.test(frame.id)) { log("bot link: a hand-off whose id is not one a place gives its work was dropped"); return; }
    const known = state.work[frame.id];
    if (known) { if (known.peer === peer && known.done) dispatchResult(frame.id); return; }
    if (!frame.files?.length || !deps.files) { start(peer, frame, []); return; }
    if (accepting.has(frame.id)) return;
    accepting.add(frame.id);
    fetched(peer, frame.id, "sent", frame.files).then((files) => { settled(`in:${frame.id}`); start(peer, frame, files); }, (error) => {
      if (!state?.peers[peer] || state.work[frame.id]) return;
      // Not got yet: tried again on a timer, and when the requester sends the hand-off again with the next session.
      if (!isGone(error)) { log(`bot link: the files of ${frame.id} are not here yet (${said(error)})`); retryLater(`in:${frame.id}`, () => accept(peer, frame)); return; }
      settled(`in:${frame.id}`);
      state.work[frame.id] = { peer, root: linkRoot(frame.id), from: frame.from.name, at: now() };
      recordResult(frame.id, { ok: false, text: `The files sent with this could not be taken in (${said(error)}), so the work was not started.`, outcome: "refused" });
    }).finally(() => { accepting.delete(frame.id); });
  }

  function start(peer: string, frame: HandoffFrame, files: readonly PassedFile[]): void {
    if (!state || state.work[frame.id]) return;
    const root = linkRoot(frame.id);
    const address = { botId: linkedId(peer, frame.from.botId), threadId: root };
    const work: Work = { peer, root, from: frame.from.name, ...(frame.person ? { person: frame.person } : {}), at: now() };
    const refuse = (text: string) => { state!.work[frame.id] = work; recordResult(frame.id, { ok: false, text, outcome: "refused" }); };
    const bot = deps.bot(frame.to);
    if (!bot || bot.hidden) return refuse("That bot is no longer here.");
    const refusal = deps.refusal?.(bot) ?? deps.acceptRefusal?.(bot, peer);
    if (refusal) return refuse(refusal);
    const coordinator = deps.coordinator();
    try {
      coordinator.beginTurn({ id: root, address, brief: frame.text, level: deps.level(bot), opener: {
        requester: { kind: "external_runtime", runId: root, botId: address.botId, threadId: address.threadId },
        origin: { kind: frame.origin.kind, source: frame.origin.kind === "routine" ? "routine" : "peer", ref: frame.from.threadId, ...(frame.origin.quote ? { quote: frame.origin.quote } : {}) },
      } });
      const key = `${peer}:${frame.thread}`;
      let threadId = state.threads[key]?.threadId;
      if (!threadId || !deps.hasThread(bot.id, threadId)) {
        const opened = deps.openThread(bot, `@${frame.from.name} · work`, { botId: address.botId, name: frame.from.name, threadId: address.threadId }, frame.text);
        if (!opened) throw new Error("That bot is no longer here.");
        threadId = opened;
      }
      state.threads[key] = { threadId, at: now() };
      const { node } = coordinator.enqueue(address, root, undefined, { botId: bot.id, threadId }, frame.text, {
        mode: frame.mode, reply: frame.mode === "notify" ? "none" : "poll", thread: "standing", ...(frame.doneWhen ? { doneWhen: frame.doneWhen } : {}) });
      if (files.length) deps.files?.crossed(node.id, "sent", { botId: address.botId, name: frame.from.name }, files);
      work.child = node.id;
      state.work[frame.id] = work;
      // A room's turn for a member of this place is not a hand-off to the bot (its work thread is named after the room).
      // A failure there never stops the work: it is logged, and the hand-off goes on.
      if (!frame.thread.includes(":room:")) {
        try { deps.handed?.({ botId: bot.id, threadId, from: { botId: address.botId, name: frame.from.name }, text: frame.text }); }
        catch (error) { log(`bot link: the hand-off line for ${frame.id} was not written (${said(error)})`); }
      }
      save();
      coordinator.endTurn(root, { ok: true, text: "" });
      if (frame.mode === "notify") recordResult(frame.id, { ok: true, text: "" });
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      try { coordinator.endTurn(root, { ok: false, text: said }); } catch { /* the root never began */ }
      refuse(said);
    }
  }

  function take(peer: string, frame: Frame, saveAcknowledgment = save): void {
    if (!state?.peers[peer]) return;
    switch (frame.t) {
      case "hello": {
        const known = state.peers[peer]!;
        // A computer is the place it paired as: its name may change, its identity may not.
        if (frame.place.id !== known.place.id) { log("bot link: a hello from another place than the one paired was dropped"); return; }
        // Security: the kind a hello carries is that place's own claim, so it is neither kept nor acted on.
        const place: Place = { id: frame.place.id, name: frame.place.name };
        if (JSON.stringify([place, frame.bots]) !== JSON.stringify([known.place, known.bots])) { known.place = place; known.bots = frame.bots; save(); deps.kick(); deps.directoryChanged?.(); }
        return;
      }
      case "handoff": return accept(peer, frame);
      case "result": {
        const entry = pending.get(frame.id);
        if (entry && entry.peer !== peer) return;
        const finish = (note = "") => {
          settled(`got:${frame.id}`);
          send(peer, { t: "done", id: frame.id });
          unspool(peer, frame.id);
          if (!entry || pending.get(frame.id) !== entry) return;
          pending.delete(frame.id);
          resulted.add(frame.id);
          keepAlive();
          if (!entry.cancelled) entry.settle({ ok: frame.ok, text: `${frame.text || (frame.ok ? "" : "The work failed there without saying why.")}${note}` });
        };
        if (!entry || entry.cancelled || !frame.files?.length || !deps.files) return finish();
        if (entry.busy) return;
        entry.busy = true;
        // The result is acknowledged only once its files are here, so the working side keeps them until then.
        fetched(peer, frame.id, "returned", frame.files).then((files) => {
          deps.files!.crossed(frame.id, "returned", { botId: linkedId(peer, entry.frame.to), name: state?.peers[peer]?.bots.find((bot) => bot.id === entry.frame.to)?.name ?? "Teammate" }, files);
          finish();
        }, (error) => {
          if (isGone(error)) finish(`\n\n(The files it attached could not be brought across: ${said(error)}.)`);
          else { log(`bot link: the files of ${frame.id}'s result are not here yet (${said(error)})`); retryLater(`got:${frame.id}`, () => take(peer, frame)); }
        }).finally(() => { entry.busy = false; });
        return;
      }
      case "done": {
        const work = state.work[frame.id];
        if (work?.peer === peer && work.done && work.ackedAt === undefined) { work.ackedAt = now(); saveAcknowledgment(); }
        return;
      }
      case "cancel": {
        const work = state.work[frame.id];
        if (!work) { state.work[frame.id] = { peer, root: linkRoot(frame.id), from: "", at: now() }; recordResult(frame.id, { ok: false, text: STOPPED, outcome: "stopped" }); return; }
        if (work.peer !== peer) return;
        if (work.done) { dispatchResult(frame.id); return; }
        deps.coordinator().cancelDirect(work.root, `Stopped by ${work.from || "the requester"}`);
        return;
      }
      case "bye": return roleOf(peer) === "acceptor" ? dropPeer(peer, `The link to ${placeName(peer)} was turned off before the work came back.`, `The link to ${placeName(peer)} was turned off, so this work was stopped.`) : endDial(peer, true);
    }
  }

  /** A place that asks this one and has not for LINK_EXPIRES_MS is no longer linked. */
  function expire(): void {
    for (const peer of peersAs("acceptor")) {
      const known = state?.peers[peer];
      if (!known || isOnline(peer) || now() - known.seenAt <= LINK_EXPIRES_MS) continue;
      log(`bot link: ${known.place.name} has not connected for ${Math.round(LINK_EXPIRES_MS / DAY_MS)} days; its link ended`);
      dropPeer(peer, `${known.place.name} has not connected for ${Math.round(LINK_EXPIRES_MS / DAY_MS)} days, so the link to it ended and this was not done.`);
      deps.rooms?.expired?.(peer, known.place.name);
    }
  }

  /** Work this place runs for `peer` (or for every place) that has not ended is stopped: its result has nowhere to go. */
  function stopWorkFor(peer: string | null, reason: string): void {
    if (!state) return;
    for (const work of Object.values(state.work)) {
      if (work.done || (peer !== null && work.peer !== peer)) continue;
      try { deps.coordinator().cancelDirect(work.root, reason); } catch (error) { log(`bot link: work for ${work.peer} not stopped (${String(error)})`); }
    }
  }
  function failPending(peer: string | null, reason: string): void {
    for (const [id, entry] of pending) {
      if (peer !== null && entry.peer !== peer) continue;
      pending.delete(id);
      resulted.add(id);
      unspool(entry.peer, id);
      if (!entry.cancelled) entry.settle({ ok: false, text: reason });
    }
    keepAlive();
  }

  /** Links this place asked that ended while the other side could not be told: it is told when it can next be reached. */
  const rememberEnded = (targets: ReadonlyArray<{ origin: string; token: string }>) => {
    if (targets.length) writeEnded([...readEnded().filter((one) => !targets.some((target) => target.token === one.token)), ...targets.map((target) => ({ ...target, at: now() }))]);
  };
  /** One place's link ends; the others stay. Its session here is revoked and work waiting for it ends with the reason.
   * `stopped`: the link was turned off, so the work this place runs for that place stops, with these words. `told`: that
   * place knows. */
  function dropPeer(peer: string, reason: string, stopped?: string, told = true): void {
    const known = state?.peers[peer];
    if (!state || !known) return;
    const target = targetOf(peer);
    if (!told && target) rememberEnded([target]);
    if (stopped) stopWorkFor(peer, stopped);
    if (!known.link && state.role === "dialer") { delete state.origin; delete state.token; delete state.account; delete state.sleeps; delete state.dialed; }
    delete state.peers[peer];
    live.delete(peer);
    waking.delete(peer);
    wakeLater.delete(peer);
    if (known.sessionId) deps.revoke?.(known.sessionId);
    failPending(peer, reason);
    if (Object.keys(state.peers).length === 0) { off(true, stopped); return; }
    spool.removeSpoolOf(peer);
    save();
    deps.directoryChanged?.();
    for (const listener of outboundListeners) listener(peer);
    deps.kick();
  }

  /** A link this place asked was turned off, here or there. The only link going is the whole link going. */
  function endDial(peer: string, told: boolean): void {
    if (!state?.peers[peer]) return;
    if (Object.keys(state.peers).length === 1) off(told, OFF_STOP);
    else dropPeer(peer, `The link to ${placeName(peer)} was turned off before the work came back.`, `The link to ${placeName(peer)} was turned off, so this work was stopped.`, told);
  }

  /** Every link is off here: nothing more is sent, and work waiting on another place ends with the reason. `told`: the
   * other sides know. A place whose other side could not be told keeps what it takes to tell it later. */
  function off(told: boolean, stopped?: string): void {
    if (!state) return;
    // Only a real turn-off (the person's switch, the other side's goodbye) stops what runs here for the other place.
    if (stopped) stopWorkFor(null, stopped);
    const was = state, untold = told ? [] : peersAs("dialer").flatMap((peer) => targetOf(peer) ?? []);
    state = null;
    clearTimeout(telling);
    telling = undefined;
    // The end is written down before the link's record goes, so a server stopped in between still tells its Cloud later.
    rememberEnded(untold);
    table.removeRecord();
    for (const known of Object.values(was.peers)) if (known.sessionId) deps.revoke?.(known.sessionId);
    const peers = [...live.keys()];
    live.clear();
    waking.clear();
    wakeLater.clear();
    spool.stopRetries();
    spool.removeSpool();
    failPending(null, "The link between this place and the person's other place was turned off before the work came back.");
    for (const peer of peers) for (const listener of outboundListeners) listener(peer);
    deps.kick();
    deps.directoryChanged?.();
  }

  function receipt(remote: Remote, outcome: PeerDeliveryReceipt["outcome"], detail: string, more: Partial<PeerDeliveryReceipt> = {}): PeerDeliveryReceipt {
    return { botId: linkedId(remote.peer, remote.bot.id), botName: remote.bot.name, outcome, detail: detail.slice(0, 400), ...more };
  }

  const allowsPeer = (
    fromBotId: string,
    targetId: string,
    threadId?: string,
    extra?: (fromBotId: string, targetId: string, threadId?: string, sessionRole?: string) => boolean,
    sessionRole?: string,
  ): boolean =>
    (deps.peerAllowed ? deps.peerAllowed(fromBotId, targetId, threadId, sessionRole) : true)
    && (extra ? extra(fromBotId, targetId, threadId, sessionRole) : true);

  /** coordinate_bots for targets that live in another place; the rest go on as they always did (`local`). */
  async function coordinate(call: CoordinateBotsCall, context: CoordinateContext, local: (call: CoordinateBotsCall) => Promise<CoordinateResult>): Promise<CoordinateResult> {
    if (!state || context.external) return local(call);
    const hasPeerFilter = Boolean(deps.peerAllowed || context.peerAllowed);
    const isAllowed = (targetId: string) => allowsPeer(context.sender.id, targetId, context.address.threadId, context.peerAllowed);
    const byName = deps.bots().filter((bot) => !movedAway(bot) && !bot.hidden);
    const allowedHere = hasPeerFilter ? byName.filter((bot) => bot.id === context.sender.id || isAllowed(bot.id)) : byName;
    const allowedPeers = hasPeerFilter
      ? Object.fromEntries(Object.entries(state.peers).map(([peer, known]) => [
        peer,
        { ...known, bots: known.bots.filter((bot) => isAllowed(linkedId(peer, bot.id))) },
      ]))
      : state.peers;
    const matchesAllowedLocal = (raw: string): boolean => {
      const wanted = raw.trim();
      const lower = wanted.toLowerCase();
      const named = foldName(wanted);
      return allowedHere.some((bot) =>
        bot.id.toLowerCase() === lower
        || (isIdStart(wanted) && bot.id.toLowerCase().startsWith(lower))
        || (Boolean(named) && foldName(bot.name) === named));
    };
    const sharedNameFor = (raw: string): string | null => {
      if (!hasPeerFilter) return sharedName(raw);
      const matches = candidates(raw, isAllowed).filter((remote) => !remote.bot.paused && isAllowed(linkedId(remote.peer, remote.bot.id)));
      if (matches.length < 2) return null;
      const listed = matches.slice(0, 12).map((remote) => `${remote.bot.name} on ${placeName(remote.peer)} (id ${linkedId(remote.peer, remote.bot.id)})`).join("; ");
      return `${matches.length} bots of the person's other places are named "${raw.trim().slice(0, 120)}", so nothing was sent: ${listed}${matches.length > 12 ? `; and ${matches.length - 12} more` : ""}. Send it again with the id of the one you mean.`;
    };
    const resolveFor = (raw: string): Remote | undefined => {
      if (!hasPeerFilter) return resolve(raw);
      if (matchesAllowedLocal(raw)) return undefined;
      const all = candidates(raw, isAllowed);
      if (all.length === 0) return undefined;
      const permitted = all.filter((remote) => isAllowed(linkedId(remote.peer, remote.bot.id)));
      if (permitted.length > 0) {
        const awake = permitted.length > 1 ? permitted.filter((remote) => !remote.bot.paused) : permitted;
        return awake.length === 1 ? awake[0] : undefined;
      }
      return all[0];
    };
    for (const raw of call.botIds) { const shared = bothPlaces({ raw, here: allowedHere, peers: allowedPeers, placeName }) ?? sharedNameFor(raw); if (shared) return { status: 403, body: { error: shared } }; }
    const away = new Map<string, Remote>();
    for (const raw of call.botIds) { const remote = resolveFor(raw); if (remote) away.set(raw, remote); }
    if (away.size === 0) return local(call);
    const here = call.botIds.filter((raw) => !away.has(raw));
    const receipts: PeerDeliveryReceipt[] = [];
    const refused: string[] = [];
    const targets = [...new Map([...away.values()].map((remote) => [linkedId(remote.peer, remote.bot.id), remote])).values()];
    const mode = call.consult ? "consult" as const : call.reply === "none" ? "notify" as const : "work" as const;
    const coordinator = deps.coordinator();
    const rootId = (context.parentId ? coordinator.node(context.parentId)?.rootId : undefined) ?? context.generation;
    for (const remote of targets) {
      const place = placeName(remote.peer), linked = linkedId(remote.peer, remote.bot.id);
      if (!isAllowed(linked)) {
        const denied = "That teammate is not reachable in this role.";
        refused.push(denied);
        receipts.push({ botId: linked, outcome: "failed", detail: denied });
        continue;
      }
      const unsupported = unsupportedHere(call, context, place) ?? context.notOwners ?? staysHere(rootId, remote.peer);
      if (unsupported) { refused.push(unsupported); receipts.push(receipt(remote, "failed", unsupported)); continue; }
      const threadId = `${linked}:${call.thread === "new" ? `${context.generation}:${receipts.length}` : context.address.threadId}`;
      try {
        // Masked here, before the runtime cuts the brief to its own size: a secret cut in half is no longer known as one.
        const brief = redactSecretsInText(call.message), doneWhen = call.doneWhen ? redactSecretsInText(call.doneWhen) : call.doneWhen;
        const masked = brief !== call.message || doneWhen !== call.doneWhen ? ` ${MASKED_TOLD}` : "";
        const { node, duplicate } = coordinator.enqueue(context.address, context.generation, context.parentId, { botId: linked, threadId }, brief, {
          mode, reply: call.reply === "none" ? "none" : "resume", thread: call.thread === "new" ? "new" : "standing", rework: call.rework, ...(doneWhen ? { doneWhen } : {}) });
        const returns = mode === "notify" ? "nothing comes back from it" : "its result will resume you";
        if (!duplicate && call.files?.length) deps.files?.crossed(node.id, "sent", { botId: context.sender.id, name: context.sender.name }, call.files);
        const files = call.files?.length && !deps.files ? " Its files were not sent: files do not cross to the other place here, so put what it needs in the message." : "";
        const online = isOnline(remote.peer);
        // Said first, so a computer whose Cloud sleeps has asked it to wake before the bot is told what happens next. Only
        // work a person's own line started may wake it; a routine's or a scheduled run's waits as before.
        const person = coordinator.status(node.id)?.assignment?.origin?.kind === "person";
        if (!online) for (const listener of wantedListeners) listener(person, remote.peer);
        // Where this place asks, work no person waits on is looked at again once its wait is over (host.validate, away.ts).
        if (!online && roleOf(remote.peer) === "dialer" && !person) { const later = setTimeout(() => deps.kick(), backgroundWait + 50); later.unref?.(); }
        const told = !online && waking.has(remote.peer) ? `Finish your turn and tell the person ${place} is waking up for it.` : `Finish your turn and tell the person it waits for ${place}.`;
        receipts.push(receipt(remote, duplicate && node.status !== "queued" ? "injected" : "queued",
          duplicate ? `already sent to ${remote.bot.name} on ${place}: it is ${node.status === "queued" ? "queued" : "under way"} and ${returns}`
            : online ? `sent to ${remote.bot.name} on ${place}; ${returns}.${files}${masked}` : `${offlineNote(remote.peer, person)}; ${returns} then. ${told}${files}${masked}`,
          { requestId: node.id }));
        if (!duplicate) {
          context.handed(node.id);
          deps.sentRow({ sender: context.sender, threadId: context.address.threadId, recipient: { id: linked, name: `${remote.bot.name} (${place})` }, workThreadId: threadId, nodeId: node.id, ...(context.address.groupId && !deps.rooms?.member(context.address.groupId, linked) ? { roomId: context.address.groupId } : {}),
            ...(call.reason ? { reason: call.reason } : {}), ...(call.doneWhen ? { doneWhen: call.doneWhen } : {}) });
        }
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        refused.push(said);
        receipts.push(receipt(remote, "failed", said));
      }
    }
    return withTargetsHere(call, here, { receipts, refused, message: `Handed to the person's other place. ${call.reply === "none" ? "Nothing comes back from a one-way notice." : "Finish your turn now: the result resumes you when it is back."}` }, local);
  }
  /** Why this call cannot go to another place at all, or null. */
  function unsupportedHere(call: CoordinateBotsCall, context: CoordinateContext, place: string): string | null {
    // A bot of another place is in no room here. Named from a room, it gets the work directly, in a thread of its own
    // there, and its result comes back to the room, as for any bot outside a room.
    return context.problem ? context.problem
      : call.groupId && call.groupId !== context.address.groupId ? `${place}'s bots are in no room here: hand it to the bot from your own conversation, or from the room you are speaking in`
      : call.answers || call.post || call.ownThread ? `That does not reach ${place} yet: send the bot plain work or a question instead`
      : call.consult && call.reply === "none" ? "consult asks a question whose answer comes back to you; leave reply out" : null;
  }
  /** On a computer: work no person waits on, for a Cloud that cannot be reached now, that waits no longer (away.ts): why, or
   * undefined. Only work the Cloud never took is given up, so nothing is stopped there for it. On the Cloud nothing is. */
  function givenUp(node: HandoffView, peer: string): string | undefined {
    if (roleOf(peer) !== "dialer" || deps.coordinator().status(node.id)?.assignment?.origin?.kind === "person") return undefined;
    const one = live.get(peer), queued = one?.outbox.some((entry) => entry.frame.t === "handoff" && entry.frame.id === node.id) === true;
    const said = cloudUnreachableTooLong(node, placeName(peer), neverSent(node) || queued, now(), backgroundWait);
    if (!said) return undefined;
    if (one && queued) one.outbox = one.outbox.filter((entry) => !(entry.frame.t === "handoff" && entry.frame.id === node.id));
    const entry = pending.get(node.id);
    if (entry) { entry.cancelled = true; pending.delete(node.id); keepAlive(); entry.settle({ ok: false, text: said }); }
    resulted.add(node.id);
    return said;
  }
  /** The coordinator's host with other places' bots in it: their nodes run there, every other node as before. */
  function host(inner: CoordinatorHost): CoordinatorHost {
    const awayNode = (node: HandoffView) => isLinkedId(node.botId);
    const peerOf = (node: HandoffView) => parseLinked(node.botId)?.peer ?? "";
    const workOf = (parent: HandoffView | undefined) => (parent && awayNode(parent) ? state?.work[handoffOfRoot(parent.id)] : undefined);
    const nameOf = farName;
    return {
      ...inner,
      validate: (node, parent) => {
        if (!awayNode(node)) return inner.validate(node, parent && awayNode(parent) ? undefined : parent);
        if (!node.parentId) return undefined;
        // Never "not delivered" for work that went: it was, and the link going stops it there.
        if (!state) return node.status === "queued" ? "The link to the person's other place was turned off, so this was not sent."
          : `The link to the person's other place was turned off while ${nameOf(node.botId)} worked on this, so its result will not come back.`;
        const left = deps.rooms?.problem(node);
        if (left) return left;
        if (parent && deps.peerAllowed && !deps.peerAllowed(parent.botId, node.botId, parent.threadId, parent.sessionRole ?? node.sessionRole)) {
          return "That teammate is not reachable in this role.";
        }
        if (!remoteOf(node.botId)) return "That bot's place is no longer linked, or the bot is no longer there.";
        const peer = peerOf(node);
        return isOnline(peer) ? undefined : givenUp(node, peer);
      },
      // A node that only stands for who asked (a room, another place's requester) has no parent and runs nothing: it is
      // never busy, so it ends as soon as the work under it has ended, whether or not any place is connected.
      busy: (node) => (awayNode(node) ? Boolean(node.parentId) && !isOnline(peerOf(node)) : inner.busy(node)),
      holdReason: (node) => (awayNode(node) ? offlineNote(peerOf(node), deps.coordinator().status(node.id)?.assignment?.origin?.kind === "person") : inner.holdReason?.(node) as string),
      // Work for a place that cannot be reached, waiting to go or already running there, is held by no clock.
      away: (node) => (awayNode(node) ? Boolean(state) && Boolean(node.parentId) && !isOnline(peerOf(node)) : inner.away?.(node) ?? false),
      run: (node, resumed, signal, composed) => {
        if (!awayNode(node)) return inner.run(node, resumed, signal, composed);
        if (!node.parentId) return Promise.resolve({ ok: true, text: "" });
        return runRemote(node, signal);
      },
      report: (child, parent) => {
        if (awayNode(child)) {
          // It ended here without its result (cut by restarts, refused, failed): the place that runs it is told to stop.
          if (child.parentId && !resulted.delete(child.id) && child.status !== "completed") send(peerOf(child), { t: "cancel", id: child.id });
          if (deps.rooms?.reply(child, parent, nameOf(child.botId))) return;
          if (!parent || child.mode === "notify") return;
          deps.resultRow(parent, child, nameOf(child.botId));
          return;
        }
        inner.report(child, parent);
        if (parent && awayNode(parent) && state?.work[handoffOfRoot(parent.id)]) {
          recordResult(handoffOfRoot(parent.id), { ok: child.status === "completed", ...(child.outcome ? { outcome: child.outcome } : {}) }, child.id);
        }
      },
      names: (node, parent) => {
        if (awayNode(node)) return { requester: (parent && deps.bot(parent.botId)?.name) || "Teammate", assignee: nameOf(node.botId) };
        const work = workOf(parent);
        if (!work) return inner.names(node, parent);
        const { thread: _thread, ...names } = inner.names(node);
        return { ...names, requester: `${work.from} (${placeName(work.peer)})`, ...(work.person ? { person: work.person } : {}) };
      },
      park: (node, question, restored) => { if (!awayNode(node)) inner.park(node, question, restored); },
      remind: (node, closesAt) => { if (!awayNode(node)) inner.remind?.(node, closesAt); },
      levelOf: (target, source) => (isLinkedId(target.botId) ? { level: remoteOf(target.botId)?.bot.level ?? "full" } : inner.levelOf(target, source)),
      chiefOf: (address) => (isLinkedId(address.botId) ? false : inner.chiefOf(address)),
      outward: (node) => (awayNode(node) ? [] : inner.outward?.(node) ?? []),
      shareAnswer: (first, joiner) => (awayNode(first) || awayNode(joiner) ? false : inner.shareAnswer?.(first, joiner) ?? false),
      statusReply: (requester, prompt, signal) => (isLinkedId(requester) ? Promise.resolve(undefined) : inner.statusReply?.(requester, prompt, signal) ?? Promise.resolve(undefined)),
    };
  }

  /** The first link's place where this place asks: its Cloud, on a computer. */
  const cloudPeer = () => (state?.role === "dialer" ? Object.keys(state.peers).find((peer) => !state!.peers[peer]!.link) ?? null : null);
  /** Work for another place that has not ended, for its give-up to be looked at again when its wait is over. */
  const waitingWork = () => [deps.coordinator().active().filter((node) => isLinkedId(node.botId) && node.parentId), now(), backgroundWait, deps.kick] as const;
  const anyOnline = () => [...live.values()].some((one) => one.online);

  return {
    host, coordinate, resolve, candidates,
    on: () => state !== null,
    /** What this place is called, as the other places were told. */
    selfName: () => state?.self.name ?? "",
    placeName,
    /** This place is linked here now. */
    has: (peer: string) => Boolean(state?.peers[peer]),
    /** One place is connected, or (with no place named) any is. */
    online: (peer?: string) => (peer === undefined ? anyOnline() : isOnline(peer)),
    /** Which side this place is. Security: one that asks any place answers `dialer`, so what limits work from the places
     * it asks (far-side.ts) holds for a place that is also asked. */
    role: () => (peersAs("dialer").length ? "dialer" as const : peersAs("acceptor").length ? "acceptor" as const : null),
    /** Which side this place is of its link with one place. */
    roleOf,
    /** What a linked place is, as this place recorded it when the link was made. Security: undefined for a place that is
     * not linked now, so nothing is ever decided for it by a default. */
    kindOfLinked: (peer: string): PlaceKind | undefined => (state?.peers[peer] ? kindOf(peer) : undefined),
    /** The place a hand-off taken here came from, by the hand-off's id. Security: from this place's own record, written
     * for the session that carried it. */
    sourceOf: (handoffId: string): string | undefined => state?.work[handoffId]?.peer,
    /** The first link's other end, where this place asks. */
    cloudPeer,
    /** For the transport: where to ask the first link's place, and as whom. */
    dial: () => { const peer = cloudPeer(); return peer ? targetOf(peer) : null; },
    /** For the transport: where to ask one place, and as whom. */
    targetOf,
    /** Every place this one asks: its key, and whether the sleep of a Cloud applies to it. */
    dials: () => peersAs("dialer").map((peer) => ({ peer, cloud: kindOf(peer) === "cloud", tunnel: state?.peers[peer]?.link?.via === "tunnel", dialed: (state?.peers[peer]?.link ?? (peer === cloudPeer() ? state : undefined))?.dialed === true })),
    /** The identity a linked place was linked as. */
    identityOf: (peer: string): string | null => state?.peers[peer]?.place.id ?? null,
    /** The place whose link this session is, where it asks this place. */
    peerOfSession: (sessionId: string) => peersAs("acceptor").find((peer) => state?.peers[peer]?.sessionId === sessionId) ?? null,
    /** `role`, `origin`, `account`, `peer` and `peers` are the first link's, as a version that knows one link reads them;
     * `links` is every link. Never a sign-in. */
    status: () => (state ? { on: true as const, role: state.role, online: anyOnline(), self: state.self,
      ...(state.role === "dialer" ? { origin: state.origin ?? null, account: state.account ?? null, peer: state.peers[cloudPeer() ?? ""]?.place ?? null } : {}),
      peers: Object.entries(state.peers).filter(([, known]) => !known.link).map(([peer, known]) => ({ ...known.place, online: isOnline(peer), bots: known.bots.length })),
      links: Object.entries(state.peers).map(([peer, known]) => ({ key: peer, role: roleOf(peer)!, kind: kindOf(peer), environmentId: known.place.id, name: known.place.name, online: isOnline(peer), bots: known.bots.length, seenAt: known.seenAt,
        ...(roleOf(peer) === "dialer" ? { origin: (known.link ?? state!).origin ?? null, ...((known.link ?? state!).account ? { account: (known.link ?? state!).account } : {}) } : {}), ...(known.link?.via ? { via: known.link.via } : {}) })),
      bots: Object.values(state.peers).reduce((sum, known) => sum + known.bots.length, 0), waiting: pending.size }
      : (() => { const ended = [...new Set(readEnded().map((one) => one.origin))]; return { on: false as const, ...(ended.length ? { ended } : {}) }; })()),
    /** Every bot of every linked place, with its address here. `kind`: what that place is, as this place recorded it when
     * the link was made. */
    linked: (asker?: LinkPeerAsker) => Object.entries(state?.peers ?? {}).flatMap(([peer, known]) => known.bots
      .filter((bot) => !asker || allowsPeer(asker.botId, linkedId(peer, bot.id), asker.threadId, asker.peerAllowed))
      .map((bot) => ({ id: linkedId(peer, bot.id), peer, place: known.place, kind: kindOf(peer), online: isOnline(peer), bot }))),
    reachableElsewhere: (asker?: LinkPeerAsker) => {
      if (!asker || (!deps.peerAllowed && !asker.peerAllowed)) return table.reachableElsewhere();
      if (!state) return "";
      const far = Object.entries(state.peers).flatMap(([peer, known]) => known.bots
        .filter((bot) => !bot.paused && allowsPeer(asker.botId, linkedId(peer, bot.id), asker.threadId, asker.peerAllowed))
        .map((bot) => ({ peer, bot })));
      if (!far.length) return "";
      const places = [...new Set(far.map(({ peer }) => placeName(peer)))].join(", ");
      const listed = far.slice(0, 12).map(({ peer, bot }) => `${bot.name} on ${placeName(peer)} (id ${linkedId(peer, bot.id)})`).join(", ");
      return `Through the link to ${places} you can also reach: ${listed}${far.length > 12 ? `, and ${far.length - 12} more` : ""}.`;
    },
    /** On a computer: the Cloud was woken for work a person waits on as often as an hour allows; it is woken again by itself in `ms`. */
    wakeLater(peer: string, ms: number): void { if (ms > 0) wakeLater.set(peer, now() + ms); else wakeLater.delete(peer); },
    agents: (asker?: LinkPeerAsker) => table.agents()
      .filter((one) => !asker || allowsPeer(asker.botId, one.id, asker.threadId, asker.peerAllowed)),
    /** This place asks another from now on: it keeps that place's address, its sign-in there and the account that was for.
     * A Cloud is the first link where this place has none or asks in it already; every other place is a link of its own.
     * The same place at the same address keeps its bots and work. Answers why not, or null. */
    turnOn(input: { self: Place; origin: string; token: string; account?: string; peer: Place; kind?: PlaceKind; via?: "tunnel"; dialed?: boolean }): string | null {
      const key = peerKey(input.peer.id), kind = input.kind ?? "cloud", before = state?.peers[key];
      if (roleOf(key) === "acceptor") return `${placeName(key)} is linked to this place already, from its side.`;
      const firstLink = () => kind === "cloud" && (!state || state.role === "dialer");
      const same = before && !before.link === firstLink() && (before.link ?? state!).origin === input.origin ? before : undefined;
      const replaced = [...(before && !same ? [key] : []), ...(firstLink() && cloudPeer() && cloudPeer() !== key ? [cloudPeer()!] : [])];
      if (peersAs("dialer").filter((peer) => peer !== key && !replaced.includes(peer)).length >= PEERS_MAX) return "This place already links as many places as it can. Turn the link to one of them off first.";
      for (const peer of replaced) { if (state && Object.keys(state.peers).length === 1) off(false); else dropPeer(peer, `The link to ${placeName(peer)} was replaced before the work came back.`, undefined, false); }
      state ??= { v: 2, role: "dialer", self: input.self, peers: {}, threads: {}, work: {} };
      state.self = input.self;
      const sleeps = (same?.link ?? (same ? state : undefined))?.sleeps === true, known = { place: input.peer, bots: same?.bots ?? [], seenAt: now() };
      const asks = { origin: input.origin, token: input.token, ...(input.account ? { account: input.account } : {}), ...(sleeps ? { sleeps } : {}), ...(input.dialed ? { dialed: true as const } : {}) };
      if (firstLink()) {
        delete state.account; delete state.sleeps; delete state.dialed;
        Object.assign(state, asks);
        state.peers[key] = known;
      } else state.peers[key] = { ...known, kind, link: { role: "dialer", ...asks, ...(input.via ? { via: input.via } : {}) } };
      save();
      if (!same) deps.linked?.(key);
      deps.kick();
      deps.directoryChanged?.();
      return null;
    },
    /** One place that asks this one is paired. The session its link used before is returned, for the caller to end; other
     * links are left as they are. Null when no more fit, or when this place asks that one itself. */
    pair(input: { self: Place; sessionId: string; computer: Place; kind?: PlaceKind }): { peer: string; replaced?: string } | null {
      const key = peerKey(input.computer.id);
      if (roleOf(key) === "dialer") return null;
      const known = state?.peers[key];
      if (!known && peersAs("acceptor").length >= (deps.kind === "cloud" ? CLOUD_PEERS_MAX : PEERS_MAX)) return null;
      state ??= { v: 2, role: "acceptor", self: input.self, peers: {}, threads: {}, work: {} };
      state.self = input.self;
      const own = state.role !== "acceptor";
      state.peers[key] = { place: input.computer, bots: known?.place.id === input.computer.id ? known.bots : [], sessionId: input.sessionId, seenAt: now(),
        ...(own || (input.kind && input.kind !== "computer") ? { kind: input.kind ?? "computer" } : {}), ...(own ? { link: { role: "acceptor" as const } } : {}) };
      save();
      deps.linked?.(key);
      deps.kick();
      deps.directoryChanged?.();
      return { peer: key, ...(known?.sessionId ? { replaced: known.sessionId } : {}) };
    },
    /** One place that asks this one is unlinked (all of them when none is named). */
    unpair(computerId?: string): void {
      const reason = "The link to that computer was turned off before the work came back.";
      for (const peer of peersAs("acceptor")) if (computerId === undefined || peer === peerKey(computerId)) dropPeer(peer, reason, `The link to ${placeName(peer)} was turned off, so this work was stopped.`);
    },
    /** Turned off where this place asks: one place's link, or (none named) every one. `told`: the other side knows;
     * otherwise it is told when it can next be reached. Places that ask this one stay linked. */
    turnOff(told: boolean, peer?: string): void {
      if (peer !== undefined) { if (roleOf(peer) === "dialer") endDial(peer, told); return; }
      if (!peersAs("acceptor").length) { off(told, OFF_STOP); return; }
      for (const one of peersAs("dialer")) endDial(one, told);
    },
    ended: readEnded,
    /** These ended links' Clouds know now. */
    forgetEnded(tokens: readonly string[]): void { writeEnded(readEnded().filter((one) => !tokens.includes(one.token))); },
    /** A session with a place began: each side sends again what the other has not acknowledged. */
    sessionStarted(peer: string): void {
      if (!state?.peers[peer]) return;
      linkOf(peer).outbox = [];
      prune();
      hello(peer);
      for (const [id, entry] of pending) { if (entry.peer !== peer) continue; if (entry.cancelled) send(peer, { t: "cancel", id }); else dispatch(entry); }
      for (const [id, work] of Object.entries(state.work)) if (work.peer === peer && work.done && work.ackedAt === undefined) dispatchResult(id);
    },
    /** Housekeeping, at start and once a day: old records go, and on the Cloud a computer long gone is unlinked. */
    tidy(): void { prune(); expire(); sweep(); if (state?.role === "dialer") armBackground(...waitingWork()); else if (peersAs("dialer").length) armBackground(...waitingWork()); },
    /** This place's bots changed (one was made, renamed, hidden, moved, deleted, paused, its look, model or level changed):
     * once changes settle (or every TELL_WITHIN_MS while they do not), the other places hear the new list, and nothing when
     * what they are told did not change. */
    botsChanged(): void {
      if (!state) return;
      const at = Date.now();
      if (!telling) tellingSince = at;
      clearTimeout(telling);
      telling = setTimeout(tellBots, Math.max(0, Math.min(deps.tellAfterMs ?? TELL_AFTER_MS, tellingSince + (deps.tellWithinMs ?? TELL_WITHIN_MS) - at)));
      telling.unref?.();
    },
    setOnline,
    /** What that place's version reads, as its last exchange said. One that turns out to read more than its last hello
     * was made for is told again, in full; so is one that reads a place strictly after all, which dropped that hello. */
    setLevel(peer: string, level: number): void {
      if (!state?.peers[peer]) return;
      const one = linkOf(peer), known = state.peers[peer]!;
      one.level = level;
      if (known.level !== level) { known.level = level; save(); }
      if (one.told !== undefined && (level > one.told || (one.told >= 3 && level < 3))) hello(peer);
    },
    /** How this place moves a file's bytes to a place it asks, while it has a way: the first link's, or `peer`'s own. */
    setTransfer(next: FileTransfer | null, peer = ""): void { if (next) transfers.set(peer, next); else transfers.delete(peer); },
    /** On the Cloud: whether a file a computer is about to put is one it need not send: the Cloud has its bytes, or the
     * hand-off or result it belongs to is already known, finished or given up. */
    holds(peer: string, id: string, way: FileWay, index: number, name: string, bytes: number): boolean {
      if (!state?.peers[peer] || !deps.files) return true;
      if (way === "sent" ? Boolean(state.work[id]) : pending.get(id)?.peer !== peer) { unspool(peer, id); return true; }
      return spool.spooled(peer, id, way, index, name, bytes);
    },
    /** On the Cloud: where the bytes of a file a computer puts go. Null when they are not wanted. */
    incoming(peer: string, id: string, way: FileWay, index: number, name: string): string | null {
      if (!state?.peers[peer] || !deps.files || index < 0 || index >= FILES_MAX) return null;
      if (way === "sent" ? Boolean(state.work[id]) : pending.get(id)?.peer !== peer) return null;
      return spool.spoolTo(peer, id, way, index, name);
    },
    /** On the Cloud: a file a computer gets: one a hand-off out to that computer carries, or one a result for it returns. */
    outgoingFile(peer: string, id: string, way: FileWay, index: number): PassedFile | undefined {
      if (!state?.peers[peer] || !deps.files) return undefined;
      if (way === "sent") { const entry = pending.get(id); return entry?.peer === peer ? entry.files[index] : undefined; }
      const work = state.work[id];
      return work?.peer === peer ? returned(work)[index] : undefined;
    },
    /** Frames from a place, each checked; one that does not parse is dropped. */
    receive(peer: string, frames: readonly unknown[]): void { receiveFrames(frames, (frame, saveAcknowledgment) => take(peer, frame, saveAcknowledgment), save, log); },
    outgoing: table.outgoing,
    hasOutgoing: table.hasOutgoing,
    /** Work a person waits on, for `peer`, that has not ended (held while the link is parked, so not in the outbox). */
    personWaiting: (peer: string) => deps.coordinator().active().some((node) => parseLinked(node.botId)?.peer === peer && Boolean(node.parentId) && deps.coordinator().status(node.id)?.assignment?.origin?.kind === "person"),
    onOutgoing(listener: (peer: string) => void): () => void { outboundListeners.add(listener); return () => outboundListeners.delete(listener); },
    /** Work was handed to a place that is not connected: a computer asks its Cloud for it now. */
    /** There is work for a place that is not connected, handed over outside `coordinate` (a room turn). */
    wanted(person = false, peer?: string): void { for (const listener of wantedListeners) listener(person, peer); },
    onWanted(listener: (person: boolean, peer?: string) => void): () => void { wantedListeners.add(listener); return () => wantedListeners.delete(listener); },
    /** The dialer is waking this place, asleep, for work a person waits on (until it answers or parks again). */
    setWaking(peer: string, on: boolean): void { if (on) waking.add(peer); else waking.delete(peer); },
    /** The first link's Cloud is on a plan that sleeps, or `peer` is. */
    sleeps: (peer = cloudPeer() ?? "") => (state?.peers[peer]?.link ?? (peer === cloudPeer() ? state : undefined))?.sleeps === true,
    setSleeps(sleeps: boolean, peer = cloudPeer() ?? ""): void {
      const asks = state?.peers[peer]?.link ?? (peer && peer === cloudPeer() ? state : undefined);
      if (asks && (asks.sleeps === true) !== sleeps) { asks.sleeps = sleeps; save(); }
    },
    close(): void { if (alive) clearInterval(alive); alive = undefined; clearTimeout(telling); telling = undefined; spool.stopRetries(); outboundListeners.clear(); wantedListeners.clear(); },
  };
}
