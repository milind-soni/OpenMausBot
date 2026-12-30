// Send to My Cloud: this computer's bots, their skills, logins, saved secrets, 1Password, settings and chats go to the person's own
// Cloud. One direction; added and updated, never deleted; one action for every entry point. Chats go by row
// (server/cloud-send-chats.ts): each conversation's rows after the last one My Cloud took, so its history goes once. A
// Cloud too old for that gets Bring newer chats' copy, only from a send the person asked for.
//
// The move ("move") is the same send run to carry everything this computer has: its apps and keys first
// (cloud-connections.mjs), then every bot and its chats whatever was once kept here, over an owner session that counts
// as someone using My Cloud so it stays awake; a sign-in that refreshes itself goes only in the final pass, and this
// computer lets go of its own copy once My Cloud has it. `check` then reads both sides to say what did not arrive
// (cloud-send-check.mjs).
//
// What each side has comes from both servers' GET /api/cloud-send; what goes is decided part by part (planSend in
// cloud-send-parts.mjs) and recorded item by item, so a send cut short goes on from the item it reached. Every write is
// one of My Cloud's own routes, over one owner session per send: the Admin's one-time code for the Cloud it verified,
// redeemed at that Cloud alone, signed out after, as Copy does. A secret reaches main only over the server's private
// port (server/login-handoff.ts) and goes only to that session.
import { createHash } from "node:crypto";
import { AUTOMATION_KINDS, BOT_PARTS, EMPTY, MOVE_BOT_PARTS, MOVE_KINDS, PICTURE_PART, differenceSignature, failedSummary, holdSameAccount, holdUnsaid, itemKey, parseSendSummary, pendingRows, agree, planSend, prove, resultKey, settleDiffering } from "./cloud-send-parts.mjs";
import { collectConnections, releaseConnections, sendConnections } from "./cloud-connections.mjs";
import { createMoveKinds, mergeRoutines } from "./cloud-send-kinds.mjs";
import { createCredentialSends } from "./cloud-send-credentials.mjs";
import { createHalfway, lineTeam } from "./cloud-send-halfway.mjs";
import { createMadeProof } from "./cloud-send-made.mjs";
import { BYTES_AT_ONCE, together } from "./cloud-send-together.mjs";
import { moveCheck, patientSession, rowIdChunks, unanswered } from "./cloud-send-check.mjs";
import { addCounts, countsOf, parseSendState } from "./cloud-send-state.mjs";
import nativeText from "./native-text.cjs";

const LOCAL_ROUTE = /^\/api\/(?:cloud-send|cloud-send\?move=1|cloud-send\/manifest|cloud-send\/chats|cloud-send\/chats\?attachments=1|cloud-send\/kind\?key=[\w%.-]{1,300}|cloud-send\/memory|cloud-send\/memory\?bot=[\w-]{1,128}|cloud-send\/files|cloud-send\/files\?path=[\w%.()~!*'-]{1,12000}&offset=\d{1,16}&length=\d{1,9}|cloud-send\/chats\/rows\?thread=[\w-]{1,200}&after=\d{1,16}&id=[\w%.-]{0,600}|cloud-send\/chats\/ids\?thread=[\w-]{1,200}&from=\d{1,9}|cloud-send\/chats\/attachment\/[A-Za-z0-9-]{1,80}\.[A-Za-z0-9]{1,10}|cloud-connections|connectors\/connected|config|bots\?messages=0|bots\/[\w-]{1,128}\/(?:skills|skills\/[a-z0-9-]{1,64}|memory|memory\/file\?path=[\w%.-]{1,200})|attachments\/[A-Za-z0-9-]{1,80}\.(?:png|jpg|gif|webp))$/u;
/** One request's chats: a few conversations' rows, well under My Cloud's body limit. */
const CHATS_BATCH_BYTES = 4 * 1024 * 1024;
const CHATS_BATCH_PAGES = 40;
/** My Cloud checks at most this many attachment names a request. */
const ATTACHMENT_NAMES = 2000;
/** My Cloud takes at most this many row ids, of at most this many conversations, a request. */
const ROW_IDS = 10_000, ROW_ID_CONVERSATIONS = 200, MEMORY_FILES = 100;
const SCOPED_READ = /^\/api\/cloud-send(?:\?move=1|\/manifest|\/chats(?:\?attachments=1)?|\/files)$/u;
const PICTURE_TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** Whole sends, which carry the chats too; a send of some items (Use this computer's, one login) never does. */
const CHAT_REASONS = new Set(["button", "my-cloud", "menu", "move", "copy"]);
const OUTDATED_FOR_MOVE = "My Cloud is updating. Your bots move there by themselves when it's done.";
/** What only the person puts on My Cloud, besides bots and automations: a login, a secret, 1Password, a skill (and their profile, below). */
const OWN_KINDS = new Set(["login", "secret", "1password", "skill", "library-skill", "imported-skill"]);
/** My Cloud has a key, an MCP server, a mailbox or a connected app of its own (the connected-apps account it comes with
 * is not one); unknown counts as yes. */
const ownConnections = async (session) => {
  const listed = await session.call("GET", "/api/cloud-connections").catch(() => null);
  if (!listed?.ok || !Array.isArray(listed.body?.connections) || listed.body.connections.some((item) => item?.kind !== "composio")
    || (Array.isArray(listed.body?.heldKeys) && listed.body.heldKeys.length > 0)) return true;
  const apps = await session.call("GET", "/api/connectors/connected").catch(() => null);
  if (!apps?.ok) return true;
  return Object.values(apps.body?.services ?? {}).some((state) => state?.connected === true);
};
/** A copy's word for what it held back because My Cloud's answer did not say whether it has it. */
export const UNSAID = "My Cloud did not say whether it has this already.";
const OUTDATED = "My Cloud needs an update before it can receive bots from this computer. It updates by itself; try again later.";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export { parseSendState };
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, 300) : null);

export class CloudSendError extends Error {
  constructor(code, message, options) { super(message, options); this.name = "CloudSendError"; this.code = code; }
}

export { unanswered };

/** Security: only a `serverError.*` key passes, so a server cannot make the page show any other catalog string. */
export function namedRefusal(answer) {
  if (answer.status !== 401 && answer.status !== 403) return null;
  const key = answer.body?.errorKey, message = sentence(answer.body?.error);
  if (typeof key !== "string" || !key.startsWith("serverError.") || key.startsWith("serverError.auth.") || !message) return null; // a sign-in gate refusal keeps the plain advice
  const params = record(answer.body.errorParams) ? Object.fromEntries(Object.entries(answer.body.errorParams).filter(([, value]) => typeof value === "string" || typeof value === "number")) : {};
  return { message, errorKey: key, errorParams: params };
}

/** One plain sentence for a failed write, from what My Cloud answered. */
function refusal(answer, fallback) {
  if (answer.status === 401 || answer.status === 403) return namedRefusal(answer)?.message ?? "My Cloud did not let this app make the change. Open My Cloud in this app once, then try again.";
  if (answer.status === 409 && /limited to \d+ bots/u.test(answer.body?.error ?? "")) return sentence(answer.body.error);
  return sentence(answer.body?.error) ? `My Cloud said: ${sentence(answer.body.error)}` : fallback;
}

/** No answer, a timeout, a rate limit or a server error: My Cloud may take the same change on the next send. */
const passing = (answer) => !answer.status || answer.status === 408 || answer.status === 429 || answer.status >= 500;
function refusedError(code, answer, fallback) {
  const named = namedRefusal(answer);
  return Object.assign(new CloudSendError(code, refusal(answer, fallback)), named ? { errorKey: named.errorKey, errorParams: named.errorParams } : {});
}

const pick = (source, names) => Object.fromEntries(names.filter((name) => source[name] !== undefined && source[name] !== null).map((name) => [name, source[name]]));

/** A bot's fields for some parts, as My Cloud's PATCH takes them: never Custom approval, which only this computer's own
 * window can grant. */
export function botPatch(bot, parts, keepsSelection = false) {
  const body = {};
  for (const part of parts) {
    const names = BOT_PARTS[part];
    if (names) Object.assign(body, pick(bot, names));
  }
  if (Array.isArray(body.mcpServers)) delete body.mcpOptIns;
  if (keepsSelection && parts.includes("tools")) Object.assign(body, body.mcpOptIns?.length ? { mcpServers: null } : { mcpOptIns: null });
  if (body.approvalMode === "custom") delete body.approvalMode;
  if (record(body.modelSelection)) body.modelSelection = pick(body.modelSelection, ["instanceId", "model", "effort", "variant"]);
  if (parts.includes("model") && record(body.modelSelection)) body.requireAvailableModel = true;
  return body;
}

/** What My Cloud's own page is told: the names of this computer's bots that wait, and counts. */
export function sendNotice(snapshot) {
  const rows = pendingRows({ rows: snapshot.rows ?? [] });
  const count = (kind) => rows.filter((row) => row.kind === kind).length;
  return {
    ready: snapshot.cloud === "ready",
    bots: rows.filter((row) => row.kind === "bot" && row.state === "only-here").map((row) => row.label),
    updatedBots: rows.filter((row) => row.kind === "bot" && row.state === "to-update").map((row) => row.label),
    skills: count("skill"), logins: count("login"), onePassword: count("1password") > 0, settings: count("setting"),
    signature: snapshot.signature ?? "",
    dismissed: Boolean(snapshot.signature) && snapshot.signature === snapshot.dismissed,
    running: Boolean(snapshot.running),
    ...(snapshot.running ? { runningReason: snapshot.running.reason, ...(snapshot.running.progress ? { progress: snapshot.running.progress } : {}),
      ...(snapshot.running.phase ? { phase: snapshot.running.phase } : {}) } : {}),
    last: snapshot.last ? told(snapshot.last, snapshot.dismissed) : null,
    whole: snapshot.whole ? told(snapshot.whole, snapshot.dismissed) : null,
    arrived: countsOf(snapshot.arrived),
  };
}

/** A send's outcome as My Cloud's page is told it: counts and reasons only. */
function told(outcome, dismissed) {
  return { at: outcome.at, reason: outcome.reason, failed: outcome.result.failed.length, sent: sentCounts(outcome.result),
    // Every failure is one trying again can't fix (1Password refused the token): no Try again.
    final: !outcome.error && outcome.result.failed.length > 0 && outcome.result.failed.every((entry) => entry.final === true),
    seen: dismissed === resultKey(outcome), ...failedSummary(outcome) };
}

/** What a send got across, in counts only: My Cloud's page names nothing of this computer's but its bots. */
function sentCounts(result) {
  return { bots: result.bots.length, updatedBots: result.updatedBots.length, skills: result.skills, logins: result.logins, ...(result.secrets ? { secrets: result.secrets } : {}), onePassword: result.onePassword,
    settings: result.settings.length, chats: result.chats ? { conversations: result.chats.conversations, messages: result.chats.messages } : null };
}

/** What a send did, in counts and the names a person recognises. `connections`: apps and keys a move carried. */
function emptyResult() {
  return { bots: [], updatedBots: [], skills: 0, logins: 0, onePassword: false, settings: [], connections: 0, chats: null, failed: [], notes: [] };
}
/** What a move carried beyond a send: automations and skill extras, memory merged, files, conversations' settings. */
const movedResult = () => ({ moved: 0, memory: 0, files: { sent: 0, kept: 0 }, conversationSettings: 0 });

/**
 * @param {{
 *   local: (route: string) => Promise<Response>,
 *   cloud: {
 *     origin(): string | null,
 *     asleep(): boolean,
 *     read(route: string): Promise<Response>,
 *     open(options?: { move?: boolean }): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ status: number, ok: boolean, body: any }>,
 *       upload(route: string, bytes: Uint8Array, type: string): Promise<{ status: number, ok: boolean, body: any }>, close(): Promise<void> }>,
 *   },
 *   handoff: (what: { kind: string, [key: string]: unknown }) => Promise<any>,
 *   store: { read(): unknown, write(value: unknown): void },
 *   onChange?: (snapshot: unknown) => void,
 *   now?: () => number,
 *   engineWaitMs?: number,
 *   space?: { disk(): unknown, grow(sizeGb: number): Promise<unknown> },
 *   team?: { bot: string, name: string, label: string },
 *   patience?: { stallMs?: number, waits?: number[], blips?: number[] },
 * }} deps `patience`: how long a move waits for a Cloud that does not answer (cloud-send-check.mjs). `open({ move: true })`: the move's session, which counts as someone using My Cloud. `engineWaitMs`: how long a
 * move waits for My Cloud to run the engines whose keys it just took. `local(route, { method })`: a change on this
 * computer's server (an app event My Cloud now collects). `space`: My Cloud's plan disk and the Admin's grow. `team`: a
 * move of this one bot into a team (team-move.mjs): only the bot, its skills, files, chats and routines go, under the
 * name the team gave it; never apps, keys, logins, settings or its notes about the person. `local` is then the bot's
 * own Cloud, and `label` names the person beside a file or bot of the same name.
 */
export function createCloudSend({ local, cloud, handoff, store, onChange = () => {}, now = Date.now, sleep, patience = {}, engineWaitMs, space, team = null, t = nativeText.englishText.t }) {
  let saved = parseSendState(safeRead(store));
  let view = { cloud: "none", plan: null, local: null, theirs: null, chats: null };
  let running = null, progress = null, checking = null, localScope = null, lining = null;
  const only = team?.bot ?? null;
  /** A route as a move of one bot asks it of either side: kept to that bot. */
  const scoped = (route) => (only ? `${route}${route.includes("?") ? "&" : "?"}bot=${only}` : route);

  function safeRead(source) { try { return source.read(); } catch { return null; } }
  function persist() { try { store.write(saved); } catch {} }
  const entry = (origin) => (saved.clouds[origin] ??= { sent: {}, proof: {}, theirs: {}, off: {}, dismissed: "", last: null, whole: null, arrived: countsOf(null), chats: {}, created: {}, creating: {}, brought: {}, release: [], files: {}, on: {},
    verified: {}, stamped: {}, settings: {}, twins: {}, halfway: {} });
  /** What a move ignores of what the person kept here: everything goes but what was removed on My Cloud. */
  const removedOnly = (off) => Object.fromEntries(Object.entries(off).filter(([, why]) => why === "removed"));
  const connectionLocal = { json: (route) => localJson(route), handoff: (what) => handoff(what) };

  function snapshot() {
    const origin = cloud.origin();
    const mine = origin ? entry(origin) : null;
    const plan = view.plan;
    return {
      cloud: origin ? view.cloud : "none",
      running: running ? { reason: running.reason, ...(progress ? { progress } : {}), ...(running.chats ? { phase: "chats" } : {}) } : null,
      rows: plan?.rows ?? [],
      cloudOnly: plan?.cloudOnly ?? [],
      pending: plan ? pendingRows(plan).length : 0,
      chats: view.chats ?? null,
      signature: plan && pendingRows(plan).length ? createHash("sha256").update(differenceSignature(plan)).digest("hex").slice(0, 32) : "",
      dismissed: mine?.dismissed ?? "",
      last: mine?.last ?? null,
      whole: mine?.whole ?? null,
      arrived: mine?.arrived ?? countsOf(null),
      cloudVersion: view.theirs?.appVersion ?? null,
      localVersion: view.local?.appVersion ?? null,
      checking,
    };
  }
  const publish = () => { const value = snapshot(); try { onChange(value); } catch {} return value; };

  const allowed = (route) => LOCAL_ROUTE.test(route.replace(/[?&]bot=[\w-]{1,128}$/u, ""));
  /** What a move of some bots reads of this computer's server names them. */
  const chosenOnly = (route) => (localScope && SCOPED_READ.test(route) ? `${route}${route.includes("?") ? "&" : "?"}scope=${localScope}` : route);
  async function localJson(route, options) {
    if (!allowed(route)) throw new CloudSendError("invalid", "Unsupported local request.");
    const response = await local(chosenOnly(route), options);
    if (!response.ok) throw new CloudSendError("local", "OpenMausBot on this computer did not answer. Try again in a moment.");
    return response.json();
  }
  async function localBytes(route) {
    if (!allowed(route)) throw new CloudSendError("invalid", "Unsupported local request.");
    const response = await local(route);
    if (!response.ok) return null;
    return new Uint8Array(await response.arrayBuffer());
  }
  async function localSend(method, route) {
    if (!LOCAL_ROUTE.test(route) || method !== "DELETE") throw new CloudSendError("invalid", "Unsupported local request.");
    const response = await local(route, { method });
    await response.body?.cancel();
    return { ok: response.ok, status: response.status };
  }
  const { sendLogin, sendSecret, sendOnePassword } = createCredentialSends({ handoff, refusedError, CloudSendError, sentence, done: (...args) => done(...args) });
  // A bot a send made there is read back for proof of what it was made with, and a copy completes it later (cloud-send-made.mjs).
  const { madeAs, completeMade } = createMadeProof({ entry, persist, scoped, parse: parseSendSummary });
  const halfway = createHalfway({ entry, persist, open: () => cloud.open({ move: true }) });
  const kinds = createMoveKinds({ localJson, localBytes, localSend, entry, persist, refusal, space, scoped,
    progress: (value) => { progress = value; publish(); } });

  async function readCloud() {
    let response;
    try { response = await cloud.read("/api/cloud-send"); } catch { return { state: cloud.asleep() ? "asleep" : "unreachable" }; }
    if (response.status === 404) return { state: "outdated" };
    if (!response.ok) return { state: response.status === 401 || response.status === 403 ? "signed-out" : "unreachable" };
    const summary = parseSendSummary(await response.json().catch(() => null));
    return summary ? { state: "ready", summary } : { state: "unreachable" };
  }

  /** `everything`: a move's plan, which goes past what the person once kept here; `copy`: a copy's, which does not, and
   * which never settles what My Cloud holds otherwise (settleDiffering). A bot a send made on My Cloud has the fields that
   * were not recorded yet sent again. */
  function plan(origin, mine, theirs, force = [], { everything = false, copy = false, repair = false } = {}) {
    const kept = entry(origin);
    // A Cloud too old to keep a secret by its id would make a new one every send.
    const going = theirs?.vault ? mine : { ...mine, items: (mine?.items ?? []).filter((item) => item.kind !== "secret") };
    // A copy leaves what is off under "Also on My Cloud"; a move carries it all. `theirs` is the copy's alone: only a copy rewrites it, so no other send reads it.
    const planned = planSend({ local: going, cloud: theirs, sent: kept.sent, off: everything && !copy ? removedOnly(kept.off) : kept.off, force, theirs: copy ? kept.theirs : {}, made: Object.keys(kept.created), held: theirs.held, repair });
    if (everything && !copy && !team) mergeRoutines(planned.rows);
    let changed = agree(kept, going, theirs);
    for (const [key, parts] of Object.entries(planned.baseline)) { kept.sent[key] = { ...kept.sent[key], ...parts }; changed = true; }
    for (const key of planned.removed) { kept.off[key] = "removed"; delete kept.sent[key]; delete kept.created[key]; changed = true; }
    if (everything && settleDiffering(planned, kept, mine, theirs, copy, repair)) changed = true;
    if (everything && !copy) { kept.moved = now(); changed = true; } // a move's plan settles: no copy may follow it (movedAt)
    if (changed) persist();
    return planned;
  }

  /** The bots My Cloud holds, with those its summary leaves out (`held`). */
  const botsThere = (theirs) => new Set([...theirs.items.filter((item) => item.kind === "bot" && item.id).map((item) => item.id), ...(theirs.held ?? [])]);
  /** My Cloud's summary leaves out a bot nobody used there, and one a send just brought can read so until its chats and
   * automations arrive. Such a bot is neither removed there nor one to make: each of this computer's bots the summary
   * lacks is looked up in My Cloud's own list of bots (`read`), and kept in `theirs.held` when it is there. A "removed"
   * mark made from such a summary is taken back. When the list cannot be read, nothing sent before is taken for removed. */
  async function unlisted(origin, mine, theirs, read) {
    const kept = entry(origin), listed = new Set(theirs.items.map((item) => item.key));
    const missing = team || only ? [] : (mine?.items ?? []).filter((item) => item.kind === "bot" && item.id && !listed.has(item.key) && kept.off[item.key] !== "you");
    theirs.held = [];
    for (const key of listed) if (kept.off[key] === "removed") delete kept.off[key]; // My Cloud holds it: it was never removed there
    if (!missing.length) return theirs;
    const bots = await read("/api/bots?messages=0").catch(() => null);
    const there = Array.isArray(bots?.bots) ? new Set(bots.bots.map((bot) => bot?.id)) : null;
    theirs.held = missing.filter((item) => (there ? there.has(item.id) : Boolean(kept.sent[item.key]) || kept.off[item.key] === "removed")).map((item) => item.id);
    for (const key of there ? theirs.held.map(itemKey.bot) : []) {
      if (kept.off[key] === "removed") delete kept.off[key];
      if (kept.creating[key]) { kept.created[key] = true; delete kept.creating[key]; } // My Cloud made it before the answer came
      kept.sent[key] ??= {};
    }
    return theirs;
  }

  /** The conversations still to go, for Settings and the page; what was known before when this computer did not answer. */
  const chatsLeft = (origin, theirs) => theirs?.chats
    ? chatsWaiting(origin, theirs).then(({ ready, busy }) => ({ waiting: ready.length + busy })).catch(() => view.chats ?? null)
    : Promise.resolve(null);

  /** Reads both sides and plans; never writes to My Cloud. */
  async function compare() {
    const origin = cloud.origin();
    if (!origin) { view = { cloud: "none", plan: null, local: null, theirs: null, chats: null }; return publish(); }
    if (cloud.asleep()) { view = { ...view, cloud: "asleep" }; return publish(); }
    const [mine, theirs] = await Promise.all([localJson("/api/cloud-send").then(parseSendSummary).catch(() => null), readCloud()]);
    if (!mine) { view = { ...view, cloud: "local-unavailable" }; return publish(); }
    if (theirs.state !== "ready") { view = { cloud: theirs.state, plan: null, local: mine, theirs: null, chats: null }; return publish(); }
    await unlisted(origin, mine, theirs.summary, (route) => cloud.read(route).then((response) => (response.ok ? response.json() : null)));
    view = { cloud: "ready", plan: plan(origin, mine, theirs.summary), local: mine, theirs: theirs.summary, chats: await chatsLeft(origin, theirs.summary) };
    return publish();
  }

  /** One send at a time; one asked while another runs waits for it, then runs as it was asked. A move (`reason: "move"`)
   * carries everything; its final pass (`final`) carries the sign-ins that refresh themselves too, and this computer lets
   * go of each once My Cloud has it. `files: false` leaves the bots' files. A copy (`reason: "copy"`) carries what a move's
   * first pass does and the app events, and changes nothing here: no sign-in is sent or let go of, no app event stops.
   * `repair`: a move of bots an older app's move left coming back on My Cloud (one-home-lines.mjs): what changed there since
   * that move stays, and so does its Chief, and their automations are left to the whole pass that follows.
   * `chosen`: a move of the bots in `scope` alone, whose copies there are its own until they arrive (cloud-send-halfway.mjs). */
  async function send({ keys = null, force = [], reason = "button", final = false, scope = null, files = true, repair = false, chosen = false } = {}) {
    while (running || lining) await (running?.promise ?? lining).catch(() => {});
    const origin = cloud.origin();
    if (!origin) throw new CloudSendError("no_cloud", "This computer has no My Cloud yet.");
    const job = { reason, carries: reason === "move" || reason === "copy", copy: reason === "copy", final: reason === "move" && final === true, scope, files: files !== false, repair: reason === "move" && repair === true, chosen, promise: null, chats: false };
    running = job;
    progress = null;
    localScope = scope;
    publish();
    job.promise = (async () => {
      try { return await sendTo(origin, job, { keys, force: Array.isArray(force) ? force.filter((key) => typeof key === "string") : [], reason }); }
      catch (error) {
        // Kept as this send's outcome, so the strip and Settings say why, instead of an earlier send's result.
        const kept = entry(origin);
        kept.last = { at: now(), reason, result: emptyResult(), error: sentence(error?.message) ?? "Nothing could be sent to My Cloud. Try again." };
        if (!keys && CHAT_REASONS.has(reason)) kept.whole = kept.last;
        persist();
        if (unanswered(error)) view = { ...view, cloud: "unreachable" };
        if (job.copy && record(error) && !Object.isFrozen(error)) error.began = job.began === true;
        throw error;
      }
      finally { running = null; progress = null; localScope = null; publish(); }
    })();
    return job.promise;
  }

  async function sendTo(origin, job, { keys, force, reason }) {
    const result = { ...emptyResult(), ...(job.carries ? movedResult() : {}) };
    const mine = parseSendSummary(await localJson(job.carries ? scoped("/api/cloud-send?move=1") : "/api/cloud-send"));
    if (!mine) throw new CloudSendError("local", "OpenMausBot on this computer did not answer. Try again in a moment.");
    // Which bot is Chief on My Cloud is My Cloud's own: a copy neither compares nor sends it (sendBotFields).
    if (job.copy || job.repair) for (const item of mine.items) delete item.parts.chief;
    const withChats = !keys && CHAT_REASONS.has(reason);
    const latest = await sendItems(origin, mine, result, { keys, force, job, withChats });
    const outcome = { at: now(), reason, result };
    const kept = entry(origin);
    kept.last = outcome;
    if (withChats) kept.whole = outcome;
    kept.arrived = addCounts(kept.arrived, sentCounts(result));
    persist();
    // A pass whose closing summary was not read plans nothing on the one from before it: what it sent would read as removed there.
    if (!latest.stale) view = { cloud: "ready", plan: plan(origin, mine, latest, [], { repair: job.repair }), local: mine, theirs: latest, chats: await chatsLeft(origin, latest) };
    return outcome;
  }

  /** A move goes only to a Cloud that says it takes one: an older one would lose the owner's lines and the checks. A copy
   * goes only to a Cloud that says it knows a copy (`copyChief`): every older one takes a copy for a move, so this
   * computer's MausBot would become its MausBot beside the Chief it made for itself, two MausBots for good. */
  async function assertTakesMove(session, outdated = OUTDATED_FOR_MOVE, copy = false) {
    const described = await session.call("GET", "/.well-known/openmausbot/environment");
    if (described.status >= 500) throw Object.assign(new CloudSendError("unreachable", "My Cloud did not answer. Try again."), { status: described.status });
    if (!(Number(described.body?.capabilities?.move) >= 1)) throw new CloudSendError("outdated", outdated);
    if (copy && !(Number(described.body.capabilities.copyChief) >= 1)) throw new CloudSendError("outdated", OUTDATED);
    return described.body.capabilities;
  }

  /** What a copy lifts lines by: this computer as a line on My Cloud names it, and the bots that live here and have a line
   * of some computer there. Null when none has. */
  async function linesHere(session) {
    const listed = await session.call("GET", "/api/bots?messages=0");
    if (!listed.ok) throw refusedError("unreachable", listed, "My Cloud did not answer. Try again.");
    const lines = new Set((listed.body?.bots ?? []).filter((bot) => bot.movedTo?.state === "moved" && /^computer-./u.test(bot.movedTo.team?.id ?? "")).map((bot) => bot.id));
    if (!lines.size) return null;
    const here = (await localJson("/api/bots?messages=0"))?.bots ?? [];
    return { team: lineTeam((await localJson("/api/cloud-connections"))?.computer), live: new Set(here.filter((bot) => lines.has(bot.id) && !bot.movedTo).map((bot) => bot.id)) };
  }

  /** Every item that waits, and then the chats, over one owner session, always signed out; what My Cloud holds after. A
   * move's apps and keys go first, so the bots that follow find their engines; then the skills only a move carries, the
   * bots, their memory and files, the chats with each conversation's settings, and last the automations, switched off. An
   * app event goes only in the final pass, when this computer lets go of it; what a bot watches too, each time as it is
   * then, and not in the top-up after a move (`files: false`), when the bots live there. */
  async function sendItems(origin, mine, result, { keys, force, job, withChats }) {
    const move = job.carries, outdated = move && !job.copy ? OUTDATED_FOR_MOVE : OUTDATED;
    const summaryRoute = move ? scoped("/api/cloud-send?move=1") : "/api/cloud-send";
    const opened = await cloud.open(job.copy ? { copy: true } : move ? { move: true } : undefined).catch((error) => { throw new CloudSendError("session", sentence(error?.message) ?? "This app could not sign in to My Cloud. Try again.", { cause: error }); });
    const session = move && !team ? patientSession(opened, { ...(sleep ? { sleep } : {}), ...(patience.blips ? { blips: patience.blips } : {}) }) : opened;
    try {
      // A copy asks first, before it reads or records a thing: one My Cloud would take for a move does not start.
      let takes = job.copy ? await assertTakesMove(session, OUTDATED, true) : null;
      // What a stopped move of chosen bots left there of a bot that goes now is that bot again, before anything is read.
      const going = team || job.chosen ? [] : mine.items.filter((item) => item.kind === "bot" && (!keys || keys.includes(item.key)) && !(move && !job.copy ? removedOnly(entry(origin).off) : entry(origin).off)[item.key]).map((item) => item.id);
      const unlifted = await halfway.lift(origin, going, session, job.copy ? await linesHere(session) : null);
      if (unlifted) throw refusedError("unreachable", unlifted, "My Cloud did not answer. Try again.");
      const before = await session.call("GET", summaryRoute);
      if (before.status === 404) throw new CloudSendError("outdated", outdated);
      const theirs = before.ok ? parseSendSummary(before.body) : null;
      if (!theirs) throw refusedError("unreachable", before, "My Cloud did not answer. Try again.");
      const asked = (route) => session.call("GET", route).then((answer) => (answer.ok ? answer.body : null));
      const summaryNow = async () => { const now = parseSendSummary((await session.call("GET", summaryRoute)).body); return now ? unlisted(origin, mine, now, asked) : null; };
      await unlisted(origin, mine, theirs, asked);
      let computer = team ? { label: team.label } : null, owned = false;
      if (move) {
        takes ??= await assertTakesMove(session, outdated);
        // Anything of the person's own on My Cloud before this copy sent a thing keeps its Chief (cloud-send-kinds.mjs sendBotFields).
        if (job.copy && Number(takes?.copyChief) >= 1) owned = theirs.items.some((item) => OWN_KINDS.has(item.kind) || (item.key === "setting:profile" && Object.values(item.parts).some((hash) => hash !== EMPTY))) || await ownConnections(session);
        // A bot moving into a team carries nothing of the person's: their apps and keys stay.
        // A sign-in that refreshes itself stays with the bots that stay: only one place can hold it.
        job.began = true; // the first write to My Cloud is next: a copy that stops from here on was one (cloud-copy.mjs start)
        if (!team) computer = await moveConnections(origin, session, result, job.final && !job.scope, job.copy);
      }
      settleCreating(origin, theirs);
      if (job.copy) await completeMade(session, origin, mine, theirs, move);
      const planned = plan(origin, mine, theirs, force, { everything: move, copy: job.copy, repair: job.repair });
      if (job.copy) {
        const same = holdSameAccount(planned, entry(origin), mine, theirs), kept = entry(origin);
        // Two logins here of one account: said once, by the copy that first sees them.
        for (const twin of same.twins.filter((twin) => !kept.twins[twin.account])) { kept.twins[twin.account] = true; result.notes.push({ kind: "twins", item: twin.labels[0] }); }
        if (same.held || same.twins.length) persist();
      }
      // What My Cloud's summary did not let this computer read is never taken for something it lacks.
      if (job.copy) for (const row of holdUnsaid(planned, theirs)) result.failed.push({ key: row.key, kind: row.kind, label: row.label, error: UNSAID });
      const wanted = keys ? new Set(keys) : null;
      const rows = pendingRows(planned).filter((row) => !wanted || wanted.has(row.key) || (row.bot && wanted.has(itemKey.bot(row.bot))))
        .filter((row) => (row.kind !== "app-event" || job.final || job.copy) && !(job.repair && AUTOMATION_KINDS.includes(row.kind)));
      if (job.final && job.files) {
        for (const item of mine.items) if (item.kind === "bot") delete entry(origin).on[`app-watch:${item.id}`];
        if (theirs.appWatch) rows.push(...mine.watches ?? []);
      }
      const total = rows.length;
      progress = total ? { done: 0, total } : null;
      publish();
      const cloudBots = botsThere(theirs);
      const localItems = new Map([...mine.items, ...mine.watches ?? []].map((item) => [item.key, item]));
      const cloudItems = new Map(theirs.items.map((item) => [item.key, item]));
      const ctx = { origin, session, result, cloudBots, localItems, cloudItems, planned: new Map(planned.rows.map((row) => [row.key, row])), bots: null, skillLists: new Map(),
        keepsSelection: theirs.mcpAccess === true, sentKeys: new Set(), sentParts: {}, keepCreated: new Set(), recorded: new Set(), held: new Set(theirs.held ?? []), owned, move, chosen: job.chosen, copy: job.copy, repair: job.repair, copyChief: Number(takes?.copyChief) >= 1, ownMove: move && !team, summaryRoute, computer: computer?.label ?? null, from: computer ?? null };
      const order = { "library-skill": 0, "imported-skill": 0, bot: 1, skill: 2, setting: 3, login: 4, secret: 4, "1password": 5 };
      const automations = new Set(AUTOMATION_KINDS);
      const goRow = async (row) => {
        try { await sendRow(ctx, row); }
        catch (error) { result.failed.push({ key: row.key, kind: row.kind, label: row.label, error: sentence(error?.message) ?? "It could not be sent.", ...(error?.final === true ? { final: true } : {}) }); }
        await recordItem(ctx, row.key).catch(() => {});
        if (progress && !job.chats) progress = { done: progress.done + 1, total };
        publish();
      };
      for (const row of rows.filter((entry) => !automations.has(entry.kind)).sort((a, b) => order[a.kind] - order[b.kind])) await goRow(row);
      const moved = move ? await movedBots(ctx) : [];
      if (move) {
        // Its notes about the person stay with them when a bot moves into a team.
        if (!team) await kinds.moveMemory(ctx, moved);
        if (job.copy) await kinds.copied(ctx, moved);
        if (job.files) {
          try { await kinds.moveFiles(ctx, moved, computer?.label); }
          catch (error) { result.failed.push({ key: "files", kind: "files", label: "Files", error: sentence(error?.message) ?? "The files could not be sent." }); }
        }
      }
      const after = await summaryNow();
      if (after) remember(origin, ctx, after);
      const latest = after ?? { ...theirs, stale: true };
      if (withChats && latest.chats) {
        job.chats = true;
        progress = null;
        publish();
        try {
          await sendChatRows(origin, session, latest, result, { everything: move && !job.copy, sizes: ctx.attachmentSizes });
          if (move) await stampHeld(origin, session, latest);
        } catch (error) { result.failed.push({ key: "chats", kind: "chats", label: "Chats", error: sentence(error?.message) ?? "The chats could not be added." }); }
      }
      if (move) {
        try { result.conversationSettings = await kinds.moveSettings(ctx); }
        catch (error) { result.failed.push({ key: "conversation-settings", kind: "chats", label: "Chats", error: sentence(error?.message) ?? "The chats' settings could not be added." }); }
        const last = rows.filter((entry) => automations.has(entry.kind) && (entry.kind !== "app-watch" || cloudBots.has(entry.id)));
        for (const row of last) await goRow(row);
        // The pass's closing plan reads My Cloud as it is now: read before the automations went, it would take each one
        // just carried for one removed there.
        if (last.length) return await summaryNow() ?? { ...latest, stale: true };
      }
      return latest;
    } finally {
      try { await session.close(); } catch {}
    }
  }

  /** The bots of this computer's that My Cloud has now, with their names. */
  async function movedBots(ctx) {
    const bots = await localBots(ctx);
    const off = ctx.copy ? entry(ctx.origin).off : {}; // a bot the person keeps off My Cloud sends no memory or files in a copy
    return [...ctx.cloudBots].filter((id) => bots.has(id) && ctx.localItems.has(itemKey.bot(id)) && !off[itemKey.bot(id)]).map((id) => ({ id, name: bots.get(id).name }));
  }

  /** This computer's apps and keys, MCP servers, mailboxes and connected apps, over the move's session. A sign-in that
   * refreshes itself goes only in the final pass; this computer then lets go of its copy once My Cloud has it, and one it
   * could not let go of yet is kept and let go of on the next final pass. */
  async function moveConnections(origin, session, result, final, copy = false) {
    const kept = entry(origin);
    const failed = (id, label, error, last) => result.failed.push({ key: id, kind: "connection", label, error: sentence(error) ?? t("native.home.itemDidNotMove"), ...(last ? { final: true } : {}) });
    if (final && kept.release.length) {
      kept.release = await releaseConnections(kept.release, { local: connectionLocal, target: session }).catch(() => kept.release);
      persist();
    }
    let collected;
    try { collected = await collectConnections(connectionLocal); }
    catch (error) { failed("connections", "Apps and keys", error?.message, false); return null; }
    const moved = await sendConnections(collected, session, { local: connectionLocal, signIns: final, keepTheirs: copy, t, ...(engineWaitMs !== undefined ? { waitMs: engineWaitMs } : {}),
      onProgress: (step) => { progress = { done: step.done, total: step.total }; publish(); } });
    result.connections += moved.moved.length + moved.runsHere.length;
    for (const failure of moved.failed) failed(failure.id, failure.label, failure.message, failure.final);
    for (const held of moved.held ?? []) result.notes.push({ kind: "held", connection: held.label });
    if (copy) for (const waits of moved.later ?? []) result.notes.push({ kind: "sign-in", connection: waits.label });
    for (const stayed of moved.runsHere) if (!stayed.off) result.notes.push({ kind: "stayed", connection: stayed.label, ...(stayed.needs ? { needs: stayed.needs } : {}) });
    if (moved.release.length) {
      kept.release = [...kept.release.filter((held) => !moved.release.some((next) => next.id === held.id)), ...moved.release];
      persist();
    }
    return collected.computer;
  }

  /** The conversations whose newest row My Cloud has not taken, not answered in now: of bots My Cloud has and that are
   * not kept here (`everything`: whatever was kept here), and of rooms, which My Cloud makes once one of their bots is
   * there. A room nobody wrote in yet goes as its active thread with no rows (`empty`), once, so My Cloud makes it too. */
  async function chatsWaiting(origin, theirs, { everything = false } = {}) {
    const listed = await localJson(scoped("/api/cloud-send/chats"));
    const kept = entry(origin);
    const cloudBots = botsThere(theirs);
    const id = (value) => typeof value === "string" && /^[\w-]{1,128}$/u.test(value);
    const thread = (value) => typeof value === "string" && /^[\w-]{1,200}$/u.test(value);
    const keptHere = (botId) => everything ? kept.off[itemKey.bot(botId)] === "removed" : Boolean(kept.off[itemKey.bot(botId)]);
    // My Cloud makes the room once one of its bots is there, as it does from a room's rows; one with no bot never goes.
    const empty = (Array.isArray(listed?.rooms) ? listed.rooms : []).filter((room) => record(room) && id(room.room) && thread(room.threadId)
      && Array.isArray(room.members) && room.members.length > 0)
      .map((room) => ({ room: room.room, threadId: room.threadId, last: 0, lastId: "", busy: false, empty: true }));
    const conversations = [...(Array.isArray(listed?.conversations) ? listed.conversations : []).filter((head) => record(head)
      && (id(head.bot) !== id(head.room)) && thread(head.threadId) && Number.isSafeInteger(head.last) && typeof head.lastId === "string"), ...empty];
    const waiting = conversations.filter((head) => {
      const cursor = kept.chats[head.threadId];
      if (cursor === "removed" || (head.bot && (!cloudBots.has(head.bot) || keptHere(head.bot)))) return false;
      return !cursor || cursor.after !== head.last || cursor.id !== head.lastId;
    });
    return { dataDir: typeof listed?.dataDir === "string" ? listed.dataDir : "", ready: waiting.filter((head) => !head.busy), busy: waiting.filter((head) => head.busy).length,
      owner: team && typeof listed?.owner === "string" && /^p_[\w-]{22}$/u.test(listed.owner) ? listed.owner : null };
  }

  /** Each waiting conversation's new rows, page by page, a few conversations per request; the cursor moves only past
   * what My Cloud took, and once My Cloud did not take a page, the conversation's later pages wait for the next send too.
   * The attachments those rows name go first, unless My Cloud has them. `result.chats.left`: the conversations that did
   * not all go (a bot answering in one, or My Cloud not taking a page), for the next send. */
  async function sendChatRows(origin, session, theirs, result, { everything = false, sizes = new Map() } = {}) {
    const { dataDir, ready, busy, owner: from } = await chatsWaiting(origin, theirs, { everything });
    const kept = entry(origin);
    const total = ready.length;
    const held = new Set();
    let batch = [], bytes = 0, done = 0;
    result.chats = { conversations: 0, messages: 0, left: busy };
    progress = total ? { done: 0, total } : null;
    publish();
    const flush = async () => {
      if (!batch.length) return;
      const names = [...new Set(batch.flatMap((page) => page.attachments))];
      for (let i = 0; i < names.length; i += ATTACHMENT_NAMES) {
        const asked = names.slice(i, i + ATTACHMENT_NAMES);
        const checked = await session.call("POST", "/api/cloud-send/chats/attachments", { names: asked });
        if (!checked.ok) throw refusedError("refused", checked, "My Cloud could not take the chats' attachments.");
        const missing = Array.isArray(checked.body?.missing) ? [...new Set(checked.body.missing)].filter((name) => asked.includes(name)) : [];
        const refusedBeside = new Set();
        let started = 0, underWay = 0;
        const noRoom = (name) => result.failed.push({ key: `attachment:${name}`, kind: "chats", label: "Attachment", error: "My Cloud's room for attachments is full, so an attachment did not go. Its chat went without it." });
        const sendAttachment = async (name) => {
          const file = await localBytes(`/api/cloud-send/chats/attachment/${name}`);
          if (!file) return void (refusedBeside.has(name) && noRoom(name));
          const others = underWay++, turn = ++started;
          const stored = await session.upload(`/api/cloud-send/chats/attachment/${name}`, file, "application/octet-stream").finally(() => { underWay--; });
          if (stored.status === 507) {
            if (others || started !== turn) refusedBeside.add(name);
            else noRoom(name);
          } else if (stored.status === 413) {
            result.failed.push({ key: `attachment:${name}`, kind: "chats", label: "Attachment", error: "An attachment is bigger than My Cloud takes, so it did not go. Its chat went without it.", final: true });
          } else if (!stored.ok) throw refusedError("refused", stored, "My Cloud could not take an attachment of the chats.");
        };
        await together(missing, (name) => sizes.get(name) ?? BYTES_AT_ONCE, sendAttachment);
        // My Cloud counts an upload that is ending twice against its room, so one refused beside others may fit alone.
        for (const name of refusedBeside) await sendAttachment(name);
      }
      // Into a team: whose lines on My Cloud become the mover's there.
      const answer = await session.call("POST", "/api/cloud-send/chats", { v: 1, dataDir, ...(from ? { owner: from } : {}),
        conversations: batch.map(({ owner, threadId, task, rows, leaf, sent }) => ({ ...owner, threadId, task, rows, leaf, sent })) });
      if (!answer.ok) throw refusedError("refused", answer, "My Cloud could not add the chats.");
      const accepted = new Set(Array.isArray(answer.body?.accepted) ? answer.body.accepted : []);
      const removed = new Set(Array.isArray(answer.body?.removed) ? answer.body.removed : []);
      for (const page of batch) {
        if (accepted.has(page.threadId) && typeof page.lastId === "string") kept.chats[page.threadId] = { after: page.last, id: page.lastId };
        else {
          if (!held.has(page.threadId) && !(removed.has(page.threadId) && page.sent)) result.chats.left++;
          held.add(page.threadId);
          if (removed.has(page.threadId) && page.sent) kept.chats[page.threadId] = "removed";
        }
      }
      result.chats.conversations += Number.isSafeInteger(answer.body?.conversations) ? answer.body.conversations : 0;
      result.chats.messages += Number.isSafeInteger(answer.body?.messages) ? answer.body.messages : 0;
      persist();
      batch = []; bytes = 0;
    };
    for (const head of ready) {
      let cursor = record(kept.chats[head.threadId]) ? kept.chats[head.threadId] : null;
      for (let pages = 0; pages < 10_000 && !held.has(head.threadId); pages++) {
        const page = await localJson(`/api/cloud-send/chats/rows?thread=${head.threadId}&after=${cursor?.after ?? 0}&id=${encodeURIComponent(cursor?.id ?? "")}`);
        if (!record(page) || !Array.isArray(page.rows)) break;
        if (page.restarted) delete kept.chats[head.threadId];
        // A room nobody wrote in yet: its thread goes with no rows, which My Cloud takes as the room to make.
        const room = head.empty === true && !page.rows.length && !page.lastId && record(page.roomInfo);
        if (page.rows.length || room) {
          const size = Buffer.byteLength(JSON.stringify(page.rows), "utf8");
          if (bytes + size > CHATS_BATCH_BYTES || batch.length >= CHATS_BATCH_PAGES) await flush();
          if (held.has(head.threadId)) break;
          const owner = head.room ? { room: head.room, ...(record(page.roomInfo) ? { roomInfo: page.roomInfo } : {}) } : { bot: head.bot };
          batch.push({ owner, threadId: head.threadId, task: record(page.task) ? page.task : null, rows: page.rows, leaf: typeof page.leaf === "string" ? page.leaf : null,
            sent: record(kept.chats[head.threadId]), last: room ? 0 : page.last, lastId: room ? "" : page.lastId,
            attachments: Array.isArray(page.attachments) ? page.attachments.filter((name) => typeof name === "string" && /^[A-Za-z0-9-]{1,80}\.[A-Za-z0-9]{1,10}$/u.test(name)) : [] });
          bytes += size;
        } else if (page.lastId) kept.chats[head.threadId] = { after: page.last, id: page.lastId };
        if (!page.more || !page.lastId) break;
        cursor = { after: page.last, id: page.lastId };
      }
      progress = { done: ++done, total };
      publish();
    }
    await flush();
  }

  /** A move has My Cloud make its owner's lines and answers its owner's among the rows it already held of this computer's
   * bots and rooms, which an earlier send or a Bring left naming nobody: this computer's row ids go, never a row. Once per
   * conversation (`stamped`): every row that arrives over the owner's session after it carries the owner already, and a
   * check that finds one that does not names its conversation again. */
  async function stampHeld(origin, session, theirs) {
    const listed = await localJson(scoped("/api/cloud-send/chats"));
    const kept = entry(origin);
    const cloudBots = botsThere(theirs);
    const threads = (Array.isArray(listed?.conversations) ? listed.conversations : []).filter((head) => record(head) && (cloudBots.has(head.bot) || typeof head.room === "string")
      && typeof head.threadId === "string" && /^[\w-]{1,200}$/u.test(head.threadId) && kept.chats[head.threadId] !== "removed" && !kept.stamped[head.threadId]).map((head) => head.threadId);
    let batch = [], ids = 0, whole = [];
    const flush = async () => {
      if (batch.length) {
        const answer = await session.call("POST", "/api/cloud-send/chats/owner", { v: 1, conversations: batch });
        if (!answer.ok) throw refusedError("refused", answer, "My Cloud could not keep the chats' lines as yours.");
      }
      for (const threadId of whole) kept.stamped[threadId] = true;
      if (whole.length) persist();
      batch = []; ids = 0; whole = [];
    };
    for (const threadId of threads) {
      for await (const chunk of rowIdChunks(localJson, threadId)) {
        if (ids + chunk.ids.length > ROW_IDS || batch.length >= ROW_ID_CONVERSATIONS) await flush();
        batch.push({ threadId, ids: chunk.ids });
        ids += chunk.ids.length;
        if (!chunk.more) whole.push(threadId);
      }
    }
    await flush();
  }

  /** What was sent is recorded against what My Cloud holds right after, a part it refused included: that part is tried
   * again only once it changes here; one it could not take just now is left out, so it stays to send. `keys`: only these. */
  function remember(origin, ctx, after, keys = ctx.sentKeys) {
    const kept = entry(origin);
    const there = new Map([...after.items, ...after.watches ?? []].map((item) => [item.key, item]));
    for (const key of keys) {
      const mine = ctx.localItems.get(key), theirs = there.get(key);
      if (!mine || !theirs) continue;
      kept.sent[key] = { ...kept.sent[key] };
      // A copy never records a part it left as My Cloud's own as sent: the next copy would take it for unchanged there.
      const own = ctx.copy ? ctx.planned.get(key)?.differs ?? [] : [];
      const recorded = (ctx.sentParts[key] ?? Object.keys(mine.parts)).filter((part) => !own.includes(part));
      for (const part of recorded) kept.sent[key][part] = [mine.parts[part], theirs.parts[part] ?? EMPTY];
      prove(kept, ctx.planned.get(key), mine, theirs, ctx.theirsBack?.has(key) ? recorded.filter((part) => part !== "def") : recorded);
      if (!ctx.keepCreated.has(key)) delete kept.created[key];
      ctx.recorded.add(key);
    }
  }

  /** Each item is recorded as soon as it went, from My Cloud's own answer for it and its skills, so a send cut short goes
   * on from the next item instead of judging what already went as My Cloud's own change. */
  async function recordItem(ctx, key) {
    const keys = [...ctx.sentKeys].filter((sent) => !ctx.recorded.has(sent));
    if (!keys.length) return;
    const answer = await ctx.session.call("GET", scoped(`/api/cloud-send?item=${encodeURIComponent(key)}${ctx.move ? "&move=1" : ""}`));
    const after = answer.ok ? parseSendSummary(answer.body) : null;
    if (!after) return;
    remember(ctx.origin, ctx, after, keys);
    persist();
  }

  /** A bot a send asked My Cloud to make and never heard back about: one My Cloud has is that send's own, so all its
   * fields go (`created`); one it lacks was never made, and goes as new. */
  function settleCreating(origin, theirs) {
    const kept = entry(origin);
    const waiting = Object.keys(kept.creating ?? {});
    if (!waiting.length) return;
    const there = new Set(theirs.items.map((item) => item.key));
    for (const key of waiting) {
      if (there.has(key)) { kept.sent[key] ??= {}; kept.created[key] = true; }
      delete kept.creating[key];
    }
    persist();
  }

  const done = (ctx, key, parts = null, keepCreated = false) => { ctx.sentKeys.add(key); if (parts) ctx.sentParts[key] = parts; if (keepCreated) ctx.keepCreated.add(key); };
  /** A bot this send made on My Cloud: its fields go whatever My Cloud's defaults are, until they are recorded, and it
   * counts as sent before, so one removed there before then stays removed. */
  function markCreated(ctx, key) {
    const kept = entry(ctx.origin);
    kept.sent[key] ??= {};
    kept.created[key] = true;
    if (ctx.copy) kept.brought[key] = true; // until My Cloud has kept where the bot came from (cloud-send-kinds.mjs copied)
    delete kept.creating[key];
    persist();
  }

  async function localBots(ctx) {
    if (!ctx.bots) {
      const listed = await localJson("/api/bots?messages=0");
      ctx.bots = new Map((Array.isArray(listed?.bots) ? listed.bots : []).filter((bot) => record(bot) && typeof bot.id === "string").map((bot) => [bot.id, bot]));
    }
    return ctx.bots;
  }
  async function localSkills(ctx, botId) {
    if (!ctx.skillLists.has(botId)) {
      const listed = await localJson(`/api/bots/${botId}/skills`);
      ctx.skillLists.set(botId, new Map((Array.isArray(listed?.skills) ? listed.skills : []).filter((skill) => record(skill) && typeof skill.name === "string").map((skill) => [skill.name, skill])));
    }
    return ctx.skillLists.get(botId);
  }

  async function sendRow(ctx, row) {
    if (MOVE_KINDS.includes(row.kind)) { if (await kinds.sendKind(ctx, row) === false) return; ctx.result.moved++; return done(ctx, row.key); }
    if (row.kind === "bot") return row.state === "only-here" ? addBot(ctx, row) : updateBot(ctx, row);
    if (row.kind === "skill") return sendSkill(ctx, row);
    if (row.kind === "setting") return sendSetting(ctx, row);
    if (row.kind === "login") return sendLogin(ctx, row);
    if (row.kind === "secret") return sendSecret(ctx, row);
    if (row.kind === "1password") return sendOnePassword(ctx, row);
  }

  async function patchBot(ctx, bot, parts, retry = new Set()) { // `retry` gathers the parts My Cloud could not take just now
    const refused = {};
    const whole = await ctx.session.call("PATCH", `/api/bots/${bot.id}`, botPatch(bot, parts, ctx.keepsSelection));
    if (whole.ok) return refused;
    for (const part of parts) {
      const body = botPatch(bot, [part], ctx.keepsSelection);
      if (!Object.keys(body).length) continue;
      const one = await ctx.session.call("PATCH", `/api/bots/${bot.id}`, body);
      if (!one.ok) { refused[part] = refusal(one, "My Cloud refused this setting."); if (passing(one)) retry.add(part); }
    }
    return refused;
  }

  async function sendPicture(ctx, bot, retry = new Set()) {
    const name = typeof bot.avatarUrl === "string" ? /^\/api\/attachments\/([A-Za-z0-9-]{1,80}\.(png|jpg|gif|webp))$/u.exec(bot.avatarUrl) : null;
    if (!name) return null;
    const bytes = await localBytes(`/api/attachments/${name[1]}`);
    if (!bytes) return "The picture could not be read on this computer.";
    const uploaded = await ctx.session.upload("/api/attachments", bytes, PICTURE_TYPES[name[2]]);
    const stored = typeof uploaded.body?.path === "string" ? uploaded.body.path.replaceAll("\\", "/").split("/").pop() : null;
    if (!uploaded.ok || !stored) { if (passing(uploaded)) retry.add(PICTURE_PART); return refusal(uploaded, "My Cloud could not store the picture."); }
    const set = await ctx.session.call("PATCH", `/api/bots/${bot.id}`, { avatarUrl: `/api/attachments/${stored}` });
    if (!set.ok && passing(set)) retry.add(PICTURE_PART); return set.ok ? null : refusal(set, "My Cloud could not use the picture.");
  }

  /** A move keeps both of two different bots of one name: the one arriving is named after this computer. */
  async function arrivingName(ctx, bot) {
    if (team) return team.name;
    if (!ctx.move || !ctx.computer) return bot.name;
    ctx.cloudNames ??= ctx.session.call("GET", "/api/bots?messages=0")
      .then((listed) => (Array.isArray(listed.body?.bots) ? listed.body.bots : []).filter(record), () => []);
    const same = (name) => typeof name === "string" && name.trim().toLocaleLowerCase() === bot.name.trim().toLocaleLowerCase();
    const taken = (await ctx.cloudNames).some((theirs) => theirs.id !== bot.id && same(theirs.name) && !(bot.defaultBot && theirs.defaultBot));
    return taken ? `${bot.name} (${ctx.computer})`.slice(0, 80) : bot.name;
  }

  /** A bot picked for selected-only servers goes only to a Cloud that keeps that choice: an older one would drop it and the bot would
   * lose them. Asked before anything is sent for the bot. */
  async function assertKeepsSelection(ctx, bot) {
    if (Array.isArray(bot.mcpServers) || !Array.isArray(bot.mcpOptIns) || !bot.mcpOptIns.length) return;
    if (!ctx.keepsSelection) throw new CloudSendError("outdated", `My Cloud needs an update before it can keep which apps ${bot.name} was chosen for. Nothing was sent for this bot. It updates by itself.`);
  }

  async function addBot(ctx, row) {
    const bot = (await localBots(ctx)).get(row.id);
    if (!bot) throw new CloudSendError("gone", "This bot is no longer on this computer.");
    await assertKeepsSelection(ctx, bot);
    const model = record(bot.modelSelection) ? pick(bot.modelSelection, ["instanceId", "model", "effort", "variant"]) : null;
    // A bot that moves into a team gets a main chat of the team's own there; its chats with the person arrive as theirs.
    const base = { id: bot.id, ...(team ? {} : { threadId: bot.threadId }), name: await arrivingName(ctx, bot), useDefaults: false };
    // Kept before asking: a send cut short while My Cloud makes the bot still knows the bot is its own (settleCreating).
    entry(ctx.origin).creating[row.key] = true;
    if (ctx.chosen) halfway.made(ctx.origin, bot.id); else persist();
    // A copy has My Cloud make it archived and asking before it acts, never wider than here, until its fields arrive; and
    // keep what it was made with (server/cloud-copy-made.ts). An older Cloud takes the narrowest access alone.
    if (ctx.copy) Object.assign(base, { copied: true, settings: { approvalMode: "ask" } });
    let created = await ctx.session.call("POST", "/api/bots", { ...base, ...(model ? { modelSelection: model, requireAvailableModel: true } : {}) });
    let modelKept = Boolean(model) && created.ok;
    if (!created.ok && model && created.status === 400) {
      created = await ctx.session.call("POST", "/api/bots", base);
      modelKept = false;
    }
    // My Cloud answered that it made none: one it holds under this id is its own, never one this send made.
    if (!created.ok && created.status >= 400 && created.status < 500) { delete entry(ctx.origin).creating[row.key]; halfway.forget(ctx.origin, [bot.id]); persist(); }
    if (!created.ok) throw refusedError("refused", created, "My Cloud could not add this bot.");
    ctx.cloudBots.add(bot.id);
    markCreated(ctx, row.key);
    await madeAs(ctx, row.key);
    const parts = Object.keys(BOT_PARTS).filter((part) => part !== "name" && (part !== "model" || modelKept));
    const retry = new Set(), refused = await patchBot(ctx, bot, parts, retry);
    // Kept archived while a field waits to go, so it is never shown half there; it is shown once the rest arrives.
    const waits = ctx.copy && retry.size > 0;
    if (waits) retry.add("archived");
    if (ctx.move) Object.assign(refused, await kinds.sendBotFields(ctx, bot.id, Object.keys(MOVE_BOT_PARTS).filter((part) => !(waits && part === "archived")), true));
    const picture = await sendPicture(ctx, bot, retry);
    if (picture) refused[PICTURE_PART] = picture;
    const accepted = retry.size ? Object.keys(ctx.localItems.get(row.key)?.parts ?? {}).filter((part) => !retry.has(part)) : null; // the parts to retry stay to send
    if (!accepted || accepted.length) done(ctx, row.key, accepted, Boolean(accepted));
    ctx.result.bots.push(bot.name);
    if ((!modelKept && model) || refused.model) ctx.result.notes.push({ kind: "model", bot: bot.name });
    if (Object.keys(refused).some((part) => part !== "model")) ctx.result.notes.push({ kind: "settings", bot: bot.name });
    for (const [key, item] of ctx.localItems) {
      if (item.kind !== "skill" || item.bot !== bot.id || ctx.planned.get(key)?.state !== "only-here") continue;
      try { await putSkill(ctx, bot.id, item.id, false); done(ctx, key); ctx.result.skills++; }
      catch (error) { ctx.result.failed.push({ key, kind: "skill", label: item.label, error: sentence(error?.message) ?? "It could not be sent." }); }
    }
    if (!ctx.move) await sendMemory(ctx, bot.id).catch(() => ctx.result.notes.push({ kind: "memory", bot: bot.name }));
  }

  async function updateBot(ctx, row) {
    const bot = (await localBots(ctx)).get(row.id);
    if (!bot) throw new CloudSendError("gone", "This bot is no longer on this computer.");
    if ((row.parts ?? []).includes("tools")) await assertKeepsSelection(ctx, bot);
    const parts = row.parts ?? [];
    const fields = parts.filter((part) => part !== PICTURE_PART && !MOVE_BOT_PARTS[part]);
    const retry = new Set(), refused = fields.length ? await patchBot(ctx, bot, fields, retry) : {};
    if (ctx.copy && retry.size && parts.includes("archived")) retry.add("archived"); // shown once the rest arrives
    const moveParts = ctx.move ? parts.filter((part) => MOVE_BOT_PARTS[part] && !retry.has(part)) : [];
    // A bot an earlier send made here and was cut short on is still arriving (`created`, until its fields are recorded).
    if (moveParts.length) Object.assign(refused, await kinds.sendBotFields(ctx, bot.id, moveParts, entry(ctx.origin).created[row.key] === true));
    if (parts.includes(PICTURE_PART)) { const picture = await sendPicture(ctx, bot, retry); if (picture) refused[PICTURE_PART] = picture; }
    const recorded = parts.filter((part) => !retry.has(part)); if (recorded.length) done(ctx, row.key, recorded, recorded.length < parts.length);
    if (Object.keys(refused).length < parts.length) ctx.result.updatedBots.push(bot.name);
    if (Object.keys(refused).length) (ctx.result.refused ??= []).push({ key: row.key, label: bot.name, parts: Object.keys(refused) });
    if (refused.model) ctx.result.notes.push({ kind: "model", bot: bot.name });
    if (Object.keys(refused).some((part) => part !== "model")) ctx.result.notes.push({ kind: "settings", bot: bot.name });
    if (entry(ctx.origin).created[row.key] && !ctx.move) await sendMemory(ctx, bot.id).catch(() => ctx.result.notes.push({ kind: "memory", bot: bot.name }));
  }

  /** The bot's own skill, by its SKILL.md: My Cloud's copy is replaced when the text changed here. */
  async function putSkill(ctx, botId, name, replace) {
    const skill = (await localSkills(ctx, botId)).get(name);
    if (!skill) throw new CloudSendError("gone", "This skill is no longer on this computer.");
    const text = await localJson(`/api/bots/${botId}/skills/${name}`);
    if (typeof text?.text !== "string") throw new CloudSendError("local", "The skill could not be read on this computer.");
    const install = (from, body) => ctx.session.call("POST", `/api/bots/${botId}/skill-template`, {
      name, description: typeof from.description === "string" ? from.description.slice(0, 1024) : "", warnings: [],
      source: typeof from.source === "string" && from.source.trim() ? from.source.slice(0, 2000) : "this computer",
      text: body, enabled: from.enabled === true,
    });
    let previous = null;
    if (replace) {
      const listed = await ctx.session.call("GET", `/api/bots/${botId}/skills`);
      const own = await ctx.session.call("GET", `/api/bots/${botId}/skills/${name}`);
      const entry = Array.isArray(listed.body?.skills) ? listed.body.skills.find((candidate) => candidate?.name === name) : null;
      if (!own.ok || typeof own.body?.text !== "string" || !entry) throw refusedError("refused", own, "My Cloud's copy of this skill could not be read, so it was left as it is.");
      previous = { entry, text: own.body.text };
      const removed = await ctx.session.call("DELETE", `/api/bots/${botId}/skills/${name}`);
      if (!removed.ok) throw refusedError("refused", removed, "My Cloud could not replace this skill.");
    }
    const added = await install(skill, text.text);
    if (added.ok) return;
    if (previous) await install(previous.entry, previous.text).catch(() => null);
    throw refusedError("refused", added, "My Cloud could not add this skill.");
  }

  async function sendSkill(ctx, row) {
    const there = ctx.cloudItems.get(row.key);
    const parts = row.parts ?? [];
    if (there && parts.length === 1 && parts[0] === "on") {
      const skill = (await localSkills(ctx, row.bot)).get(row.id);
      const set = await ctx.session.call("PATCH", `/api/bots/${row.bot}/skills/${row.id}`, { enabled: skill?.enabled === true });
      if (!set.ok) throw refusedError("refused", set, "My Cloud could not switch this skill.");
    } else {
      if (!ctx.cloudBots.has(row.bot)) throw new CloudSendError("no_bot", "Its bot is not on My Cloud.");
      await putSkill(ctx, row.bot, row.id, Boolean(there));
    }
    done(ctx, row.key, there && parts.length === 1 && parts[0] === "on" ? parts : null);
    ctx.result.skills++;
  }

  /** A new bot's memory notes go with it once; after that each side's bot keeps its own memory. */
  async function sendMemory(ctx, botId) {
    const overview = await localJson(`/api/bots/${botId}/memory`);
    const files = ["MEMORY.md", ...(Array.isArray(overview?.topics) ? overview.topics.map((topic) => topic?.path).filter((path) => typeof path === "string") : [])];
    for (const path of files.slice(0, MEMORY_FILES)) {
      const doc = await localJson(`/api/bots/${botId}/memory/file?path=${encodeURIComponent(path)}`);
      if (!doc?.exists || typeof doc.text !== "string" || !doc.text.trim()) continue;
      const put = await ctx.session.call("PUT", `/api/bots/${botId}/memory/file`, { path, text: doc.text });
      if (!put.ok) throw refusedError("refused", put, "My Cloud could not save a memory note.");
    }
  }

  async function sendSetting(ctx, row) {
    const config = await localJson("/api/config");
    const parts = row.parts ?? ["name", "email", "about", "value"];
    let body;
    if (row.key === itemKey.setting("profile")) {
      const profile = record(config?.profile) ? config.profile : {};
      const fields = { name: "name", email: "email", about: "aboutMe" };
      body = { profile: Object.fromEntries(parts.filter((part) => fields[part] && typeof profile[fields[part]] === "string").map((part) => [fields[part], profile[fields[part]]])) };
    } else if (row.key === itemKey.setting("language")) {
      if (typeof config?.language !== "string") return;
      body = { language: config.language };
    } else return;
    const saved = await ctx.session.call("PATCH", "/api/config", body);
    if (!saved.ok) throw refusedError("refused", saved, "My Cloud could not save this setting.");
    done(ctx, row.key, parts);
    ctx.result.settings.push(row.label);
  }

  /** What did not arrive of what a move carried (cloud-send-check.mjs `moveCheck`), over one owner session that counts
   * as someone using My Cloud; `snapshot().checking` says how far it is. A check that stood still too long fails as
   * unanswered, saying whether it got anywhere (`progressed`). `scope`: only the bots a move of some of them carries; its
   * credentials are copies this computer goes on using, and are not checked. */
  async function check({ scope = null, stopped, copy = false, repair = false } = {}) {
    const origin = cloud.origin();
    if (!origin) throw new CloudSendError("no_cloud", "This computer has no My Cloud yet.");
    const session = await cloud.open(copy ? { copy: true } : { move: true }).catch((error) => { throw new CloudSendError("session", sentence(error?.message) ?? "This app could not sign in to My Cloud. Try again.", { cause: error }); });
    localScope = scope;
    try {
      return await moveCheck({ session, copy, repair, kept: entry(origin), persist, localJson, handoff: team || scope ? null : handoff, scoped, now, sleep, patience, stopped, takesMove: () => assertTakesMove(session, copy ? OUTDATED : OUTDATED_FOR_MOVE, copy),
        refuse: (answer, message) => refusedError("unreachable", answer, message), onStep: (value) => { checking = value; publish(); } });
    } catch (error) {
      if (error?.code === "slow") throw Object.assign(new CloudSendError("unreachable", sentence(error.message) ?? "My Cloud did not answer.", { cause: error.cause }), { progressed: error.progressed === true });
      throw error;
    } finally {
      checking = null;
      localScope = null;
      publish();
      try { await session.close(); } catch {}
    }
  }

  return {
    snapshot,
    compare,
    send,
    check,
    /** The per-item switch. Turning on something removed on My Cloud forgets that it was sent, so it goes again. */
    setItem(key, on) {
      const origin = cloud.origin();
      if (!origin || typeof key !== "string") return publish();
      const kept = entry(origin);
      if (on) {
        if (kept.off[key] === "removed") delete kept.sent[key];
        delete kept.off[key];
      } else kept.off[key] = "you";
      persist();
      if (view.local && view.theirs) view = { ...view, plan: plan(origin, view.local, view.theirs) };
      return publish();
    },
    dismiss(signature) {
      const origin = cloud.origin();
      if (origin && typeof signature === "string") { entry(origin).dismissed = signature.slice(0, 20_000); persist(); }
      return publish();
    },
    /** `off`: what is off under "Also on My Cloud" or was removed there, by key; `sent`: the keys of what My Cloud is known to hold; `chats`: how far each conversation went; `moved`: when a move last planned for `origin` (0: never; Infinity: a record from before that was kept shows a move's pass). */
    forCopy(origin = cloud.origin()) { const kept = saved.clouds[origin]; return { off: { ...kept?.off }, sent: Object.keys(kept?.sent ?? {}), chats: { ...kept?.chats }, moved: kept?.moved || (kept?.whole?.reason === "move" || Object.keys(kept?.on ?? {}).length ? Infinity : 0) }; },
    /** The copies a move of chosen bots made on My Cloud that have not arrived (cloud-send-halfway.mjs), by bot. */
    halfway() { const origin = cloud.origin(); return origin ? halfway.marks(origin) : {}; },
    /** These bots arrived there, or what is there of them is no such copy any more. */
    settled(ids) { const origin = cloud.origin(); if (origin) halfway.forget(origin, ids); },
    /** The move that made these copies stopped: each becomes the line of this computer (`mine`). Never while a send
     * runs. The ids still to do. */
    async leaveLines(ids, mine) {
      while (running || lining) await (running?.promise ?? lining).catch(() => {});
      const origin = cloud.origin();
      if (!origin) return ids;
      lining = halfway.line(origin, ids, mine).finally(() => { lining = null; });
      return lining;
    },
    /** Each automation a move carried, by key, and whether it was on here when it went: what the switch turns on there. */
    switches() {
      const origin = cloud.origin();
      return origin ? { ...entry(origin).on } : {};
    },
    /** The same, and for each bot sent there what it began to watch there: what may come home. */
    bringsHome() {
      const origin = cloud.origin(), kept = origin ? entry(origin) : { sent: {}, on: {} };
      return { ...Object.fromEntries(Object.keys(kept.sent).filter((key) => key.startsWith("bot:")).map((key) => [`app-watch:${key.slice("bot:".length)}`, false])), ...kept.on };
    },
    /** For the native menu: what is waiting, from the last comparison, without asking anyone. */
    waiting() {
      const plan = view.plan;
      if (!plan || view.cloud !== "ready") return null;
      const rows = pendingRows(plan);
      return { bots: rows.filter((row) => row.kind === "bot" && row.state === "only-here").length, total: rows.length };
    },
  };
}
