// Copy my bots to My Cloud: this computer's bots, with their chats, memory, skills, files and automations, are copied to
// the person's own Cloud, and this computer stays exactly as it is. The computer and My Cloud are two places afterwards;
// nothing here is frozen, handed over, switched off or deleted, and nothing is switched on there. cloud-send.mjs runs the
// pass (`reason: "copy"`) and the check; this asks once, runs them when the person says so, and keeps what it found in
// its own file (userData/cloud-copy.json), never the move's journal.
//
// A copy only adds and updates on My Cloud under the same ids, so running it again is safe. Automations arrive switched
// off there; the result names the ones that are on here and off there. A sign-in that refreshes itself (an MCP server's
// own account) is not sent: only one place can hold it, so it stays here and the result names it.
import nativeText from "./native-text.cjs";
import { stayedBehind } from "./move-gaps.mjs";
import { unanswered } from "./cloud-send-check.mjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value) => (Array.isArray(value) ? value : []);
const sentence = (value) => (typeof value === "string" && value.trim() ? value.trim().replace(/\s+/gu, " ").slice(0, 300) : null);
const ACCOUNT = /^[\w.:@-]{1,200}$/u;
/** At most this many automations, sign-ins and things that did not arrive are kept by name; the rest are counted. */
export const NAMED_MAX = 50;
const LEFT_MAX = 8;
/** My Cloud that did not say it knows a copy, or did not answer, is asked again after this long; one that said yes is not
 * asked again while the app runs. */
export const KNOWS_AGAIN_MS = 60 * 60_000;

const names = (value) => list(value).filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim().slice(0, 120)).slice(0, NAMED_MAX);
const whole = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

/** A copy's outcome read back, kept to its known shape; null when it is not one. */
function parseLast(value) {
  if (!record(value) || typeof value.account !== "string" || !ACCOUNT.test(value.account) || !Number.isSafeInteger(value.at)) return null;
  const base = { account: value.account, at: value.at, ...(value.seen === true ? { seen: true } : {}) };
  if (value.ok !== true) return { ...base, ok: false, error: sentence(value.error) ?? "" };
  return { ...base, ok: true, wereOn: names(value.wereOn), wereOnMore: whole(value.wereOnMore), signIns: names(value.signIns), theirs: names(value.theirs), filesKept: whole(value.filesKept),
    ...(names(value.twins).length ? { twins: names(value.twins) } : {}), ...(value.onePasswordReplaced === true ? { onePasswordReplaced: true } : {}),
    left: list(value.left).filter((entry) => record(entry) && typeof entry.label === "string" && typeof entry.error === "string").slice(0, LEFT_MAX)
      .map((entry) => ({ label: entry.label.slice(0, 120), error: entry.error.slice(0, 300) })) };
}

/** What this keeps: per account whether the person answered the offer (`asked`: "copy" or "no"), a copy that began and
 * has not ended (`started`), and the last copy's outcome (`last`). */
export function parseCopyState(value) {
  const asked = {};
  if (record(value?.asked)) {
    for (const [account, answer] of Object.entries(value.asked)) if (ACCOUNT.test(account) && (answer === "copy" || answer === "no")) asked[account] = answer;
  }
  const started = record(value?.started) && typeof value.started.account === "string" && ACCOUNT.test(value.started.account) && Number.isSafeInteger(value.started.at)
    ? { account: value.started.account, at: value.started.at } : null;
  return { v: 1, asked, started, last: parseLast(value?.last) };
}

/** The automations that are on here and arrived switched off on My Cloud, by name (cloud-send-check.mjs `automationsOf`). */
export function onHereOffThere(automations) {
  return list(automations).filter((entry) => record(entry) && entry.on === true && entry.there === false && typeof entry.name === "string" && entry.name.trim()).map((entry) => entry.name.trim());
}

/** What a copy would bring now, counted from this computer's own lists and the send's own record, with no question to
 * My Cloud: the bots and automations My Cloud is not known to hold yet (`sent`, by key) and the conversations with
 * something new since they last went (`chats`: how far each went). Left out is what a copy leaves: what the person
 * switched off under "Also on My Cloud" or what was removed there (`off`, by key; a bot's goes with it), and a
 * conversation whose bot does not go (a bot nobody used is not in `items`, and its greeting stays with it). A room's
 * counts. Something only changed is not counted: the line says what is new. */
export function countCopy(items, conversations, { off = {}, sent = [], chats = {} } = {}) {
  const left = (item) => Boolean(off[item.key]) || (typeof item.bot === "string" && Boolean(off[`bot:${item.bot}`]));
  const going = list(items).filter((item) => record(item) && typeof item.key === "string" && !left(item));
  const known = new Set(sent), fresh = going.filter((item) => !known.has(item.key));
  const bots = new Set(going.filter((item) => item.kind === "bot").map((item) => (typeof item.id === "string" ? item.id : item.key.slice("bot:".length))));
  const waits = (head) => { const cursor = chats[head.threadId]; return cursor !== "removed" && !(record(cursor) && cursor.after === head.last && cursor.id === head.lastId); };
  return { bots: fresh.filter((item) => item.kind === "bot").length,
    chats: list(conversations).filter((head) => record(head) && (typeof head.bot !== "string" || bots.has(head.bot)) && waits(head)).length,
    automations: fresh.filter((item) => ["routine", "webhook", "call", "app-event"].includes(item.kind)).length };
}

/** An error's own name or code that says it was not this app's sentence: the runtime's, the network's, the system's. */
const RAW_CODE = /^(?:E[A-Z0-9]{2,}|ERR_|UND_ERR)/u;
const written = (error) => error instanceof Error && (error.name === "Error" || error.name === "CloudSendError") && !(typeof error.code === "string" && RAW_CODE.test(error.code));
/** The words a network error leaves in a pass's line when it is passed along as text (undici's and Node's). */
const NETWORK_TEXT = /^(?:fetch failed|other side closed|socket hang up|terminated)\.?$|\b(?:ECONN(?:REFUSED|RESET|ABORTED)|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)\b|operation was aborted/u;

/** What the person reads when a copy stopped, never an exception's own text: My Cloud not answering (no answer, a
 * timeout, a gateway error, through any cause) as the app's "can't be reached"; a sentence this app wrote as it is; any
 * other (a TypeError, a system error, or a sentence made of one's text) as the copy having stopped. */
export function copyStopped(error, t = nativeText.englishText.t) {
  if (unanswered(error)) return t("serverError.place.offline");
  const said = written(error) ? sentence(error.message) : null;
  const passedOn = [];
  for (let cause = error?.cause, depth = 0; cause && depth < 4; cause = cause.cause, depth++) if (!written(cause) && sentence(cause?.message)) passedOn.push(sentence(cause.message));
  return said && !NETWORK_TEXT.test(said) && !passedOn.some((text) => said.includes(text)) ? said : t("native.cloud.copy.failed");
}

/** What a copy did not get across, one line per thing the person knows: what a pass could not send, then what the check
 * still misses, less what the pass named already (by its key: an app or key the pass held back is not said again as
 * missing). A network error's text in a pass's line is said as My Cloud not being reached. */
function leftOf(outcome, report, t) {
  const out = new Map(), named = new Set();
  for (const entry of list(outcome?.result?.failed)) {
    if (typeof entry?.label !== "string" || !entry.label) continue;
    // Only a thing said here by name stands for its key: one with no label adds no line, so the check still says it.
    if (typeof entry.key === "string") named.add(entry.key);
    const error = sentence(entry.error);
    if (!out.has(entry.label)) out.set(entry.label, error && NETWORK_TEXT.test(error) ? t("serverError.place.offline") : error ?? t("native.cloud.stayed.notArrived"));
  }
  if (report?.ok !== true) {
    const unnamed = (ids) => list(ids).filter((id) => !named.has(id));
    const gaps = record(report.gaps) ? { ...report.gaps, connections: unnamed(report.gaps.connections) } : report.gaps;
    const secrets = record(report.secrets) ? { ...report.secrets, differs: unnamed(report.secrets.differs), missing: unnamed(report.secrets.missing) } : report.secrets;
    for (const entry of stayedBehind({ ...report, gaps, secrets }, t)) if (!out.has(entry.label)) out.set(entry.label, entry.error);
  }
  return [...out].slice(0, LEFT_MAX).map(([label, error]) => ({ label, error }));
}

/**
 * @param {{
 *   store: { read(): unknown, write(value: unknown): void },
 *   send: { copy(): Promise<any>, checkCopy(options?: { stopped?(): boolean }): Promise<any>, snapshot?(): any },
 *   cloud(): null | { origin: string | null, account: string, ready: boolean, ended: boolean, verified?: boolean },
 *   blocked(): boolean,
 *   moveStarts?(): Promise<boolean>,
 *   frozen(): Promise<boolean>,
 *   bots(): Promise<number>,
 *   counts?(): Promise<{ bots: number, chats: number, automations: number }>,
 *   asks?(): boolean,
 *   release?(): Promise<void>,
 *   onChange?(): void,
 *   now?(): number,
 *   log?(line: string): void,
 *   t?(key: string, params?: Record<string, string | number>): string,
 * }} deps `cloud`: My Cloud by the Admin's verified word, whatever it says about moves. `blocked`: a move's journal
 * holds this computer (any phase, but not a move the Admin paused before anything froze), it has a bot or place move, or
 * it does not run its own copy: no copy is offered or started. `held`: what blocks is a move that began here and waits
 * (the Admin paused it), which Settings says beside the button. `moveStarts`: the one-time move starts by itself now (the
 * Admin lets this account move and there is nothing to choose), so the offer does not come up.
 * `frozen`: this computer's server is frozen for a move. `bots`: how many bots here a person could copy. `counts`: what a copy would carry now, counted, for the offer. `asks`: whether
 * the offer may come up by itself (false with several accounts here, or while the person keeps this computer's bots
 * here); the button in Settings works either way. `release`: signs the copy's session out. `knows`: whether My Cloud
 * says it knows a copy (`copyChief`), asked only while it is awake (null when not asked); the offer comes up only on a
 * yes, and a no or a failure is asked again at most once an hour (`knowsCopy`).
 */
export function createCloudCopy({ store, send, cloud, blocked, held = () => false, moveStarts = async () => false, frozen, bots, counts = async () => null, asks = () => true, knows = async () => true, release = async () => {}, onChange = () => {}, now = Date.now, log = () => {}, t = nativeText.englishText.t }) {
  let running = null, step = null, offering = false, closed = false, knew = null;

  const read = () => { try { return parseCopyState(store.read()); } catch { return parseCopyState(null); } };
  const write = (change) => { const next = { ...read(), ...change }; try { store.write(next); } catch (error) { log(`cloud copy: its state was not saved (${error?.message ?? error})`); } return next; };
  const publish = () => { try { onChange(); } catch {} };
  /** My Cloud, when a copy can go to it now: ready, with an address, not ended, by a verified sign-in. */
  const target = () => { const mine = cloud(); return mine && mine.verified !== false && mine.ready && mine.origin && !mine.ended ? mine : null; };
  const available = () => Boolean(target()) && !blocked();
  const lastOf = (account) => { const last = read().last; return last && last.account === account ? last : null; };

  /** A copy the app closed on is said as one that stopped: nothing resumes by itself. */
  function settleCutShort() {
    const kept = read();
    if (running || !kept.started) return;
    write({ started: null, last: { account: kept.started.account, at: now(), ok: false, error: t("native.cloud.copy.cutShort") } });
  }

  /** Whether My Cloud says it knows a copy: a yes is kept for this run, a no or no answer for an hour. A question left
   * unasked (My Cloud asleep) keeps nothing. Looks that overlap share one question. */
  async function knowsCopy({ account, origin }) {
    const kept = knew?.account === account && knew.origin === origin ? knew : null;
    if (kept && (kept.yes || now() - kept.at < KNOWS_AGAIN_MS)) return kept.asking ?? kept.yes;
    const asking = knows().then((answer) => (answer === null ? null : answer === true), () => false);
    const entry = knew = { account, origin, at: now(), yes: false, asking };
    const answer = await asking;
    if (knew === entry) knew = answer === null ? null : { account, origin, at: entry.at, yes: answer };
    return answer === true;
  }

  /** Whether the offer comes up: asked again after every change of account or of My Cloud, never while a copy runs, nor
   * over a copy's failed line, which says why until it is closed or another copy starts. */
  async function look() {
    if (closed) return;
    settleCutShort();
    const mine = target();
    const failed = () => { const last = lastOf(mine.account); return Boolean(last && !last.ok && !last.seen); };
    let next = false;
    if (mine && !running && !blocked() && asks() && !read().asked[mine.account] && !failed()) {
      // A Cloud that would refuse the copy (one from before copies, or one asleep or not answering, which may be) is
      // not offered one: the offer waits for it.
      next = !(await moveStarts().catch(() => true)) && !(await frozen().catch(() => true)) && (await bots().catch(() => 0)) > 0
        && (await knowsCopy(mine)) === true;
      // A move or a copy may have begun while this asked: its line says what happens then, never the offer beside it.
      if (closed || running || blocked() || failed()) next = false;
    }
    if (next !== offering) { offering = next; publish(); }
  }

  async function pass(account, origin, went) {
    // Security: every step goes to the Cloud the person said yes for, never to the Cloud of an account signed in since.
    const at = (next) => {
      const mine = target();
      if (!mine || mine.account !== account || mine.origin !== origin) throw new Error(t("native.cloud.copy.otherCloud"));
      if (blocked()) throw new Error(t("native.cloud.copy.unavailable"));
      step = next;
      publish();
    };
    const stopped = () => closed;
    at("copy");
    // What My Cloud kept as its own is counted over every pass: the second one finds the first one's already settled.
    const notes = [];
    let filesKept = 0;
    const run = async () => {
      const result = await send.copy();
      notes.push(...list(result?.result?.notes));
      filesKept += whole(result?.result?.files?.kept);
      return result;
    };
    let outcome = await run();
    went.copied = true;
    at("check");
    let report = await send.checkCopy({ stopped });
    // This computer goes on working while it is copied: what changed meanwhile goes once more, then the rest is named.
    if (report?.ok !== true) {
      at("copy");
      outcome = await run();
      at("check");
      report = await send.checkCopy({ stopped });
    }
    const on = onHereOffThere(report?.automations);
    const signIns = [...new Set(notes.filter((note) => note?.kind === "sign-in" && typeof note.connection === "string").map((note) => note.connection))];
    // What was different on My Cloud and was left as it is there: things by name, keys and apps by their id's own name.
    const theirs = [...new Set([...notes.filter((note) => note?.kind === "theirs" && typeof note.item === "string").map((note) => note.item),
      ...list(report?.secrets?.theirs).filter((id) => typeof id === "string").map((id) => report?.labels?.[id] ?? id.replace(/^(?:mcp|key|secret|login):/u, ""))])];
    const twins = [...new Set(notes.filter((note) => note?.kind === "twins" && typeof note.item === "string").map((note) => note.item))];
    return { account, at: now(), ok: true, wereOn: on.slice(0, NAMED_MAX), wereOnMore: Math.max(0, on.length - NAMED_MAX), signIns: signIns.slice(0, NAMED_MAX), theirs: theirs.slice(0, NAMED_MAX),
      filesKept, left: leftOf(outcome, report, t), ...(twins.length ? { twins: twins.slice(0, NAMED_MAX) } : {}),
      ...(notes.some((note) => note?.kind === "1password-replaced") ? { onePasswordReplaced: true } : {}) };
  }

  /** Copies now. Refused while a move holds this computer or My Cloud is not ready; a copy already running is that one. */
  function start() {
    if (running) return running;
    const mine = target();
    if (!mine || blocked()) throw new Error(t("native.cloud.copy.unavailable"));
    const account = mine.account, origin = mine.origin;
    offering = false;
    const answer = read().asked[account], went = { copied: false };
    write({ asked: { ...read().asked, [account]: "copy" }, started: { account, at: now() } });
    running = (async () => {
      let last, asked = null;
      try {
        if (await frozen()) throw new Error(t("native.cloud.copy.unavailable"));
        last = await pass(account, origin, went);
      } catch (error) {
        log(`cloud copy: stopped (${error?.message ?? error})`);
        last = { account, at: now(), ok: false, error: copyStopped(error, t) };
        // A copy that never wrote to My Cloud (refused as too old, not reached) is not the person's answer: the offer can
        // come back, and "Not now" stays as it was.
        if (!went.copied && error?.began !== true) {
          asked = { ...read().asked };
          if (answer) asked[account] = answer; else delete asked[account];
        }
      }
      write({ started: null, last, ...(asked ? { asked } : {}) });
      await release().catch(() => {});
    })().finally(() => { running = null; step = null; publish(); });
    publish();
    return running;
  }

  /** The copy's line on this computer's page: the offer, how far a copy is, or its outcome until it is closed. */
  function view() {
    const sent = send.snapshot?.();
    if (running) {
      const progress = step === "copy" && sent?.running?.reason === "copy" && sent.running.progress ? { done: sent.running.progress.done, total: sent.running.progress.total } : null;
      return { phase: "copying", step: step === "check" ? "check" : sent?.running?.phase === "chats" ? "chats" : "copy", ...(progress ? { progress } : {}) };
    }
    if (offering && !blocked()) return { phase: "offer" };
    const mine = cloud();
    const last = mine ? lastOf(mine.account) : null;
    if (!last || last.seen) return null;
    return last.ok ? { phase: "done", at: last.at, wereOn: last.wereOn, wereOnMore: last.wereOnMore, signIns: last.signIns, theirs: last.theirs, filesKept: last.filesKept, left: last.left,
      ...(last.twins ? { twins: last.twins } : {}), ...(last.onePasswordReplaced ? { onePasswordReplaced: true } : {}) } : { phase: "failed", at: last.at, error: last.error };
  }

  return {
    look,
    start,
    view,
    running: () => Boolean(running),
    /** What a copy would carry now, counted, for the offer; null when this computer can't say. */
    async preview() {
      const found = await counts().catch(() => null);
      return found ? { bots: whole(found.bots), chats: whole(found.chats), automations: whole(found.automations) } : null;
    },
    /** What Settings shows: whether the button is there, a copy under way, and the last copy's outcome. */
    state() {
      const mine = cloud();
      const last = mine ? lastOf(mine.account) : null;
      const { account: _account, seen: _seen, ...outcome } = last ?? {};
      const waits = !running && Boolean(target()) && held();
      return { available: available(), running: Boolean(running), last: last ? outcome : null, ...(waits ? { held: true } : {}) };
    },
    /** "Not now": a no that is kept for this account. The button in Settings still copies. */
    decline() {
      const mine = cloud();
      if (mine) write({ asked: { ...read().asked, [mine.account]: "no" } });
      offering = false;
      publish();
    },
    /** The outcome's line was closed; Settings still says it. */
    seen() {
      const kept = read();
      if (kept.last && !kept.last.seen) write({ last: { ...kept.last, seen: true } });
      publish();
    },
    close() { closed = true; },
  };
}
