// Main's side of the one-time move to My Cloud (one-home.mjs) and of the send it runs (cloud-send-main.mjs): its
// journal, this computer's server's freeze, My Cloud's owner sessions, the person's typing, and coming home when My
// Cloud ends (one-home-again.mjs). The Admin's word decides: a move starts only for an account it lets move, to a Cloud
// that is ready, and a Cloud it holds after it ended brings everything home, as does its word that the Cloud this computer
// moved to is gone while My Cloud is another (`gone`). The person's own
// choice to keep this computer's bots here (Settings → MausBot Cloud, Advanced) is kept beside the journal.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { installCloudSend, openOwnerSession } from "./cloud-send-main.mjs";
import { choosable, createBotMove } from "./bot-move-main.mjs";
import { countCopy, createCloudCopy } from "./cloud-copy.mjs";
import { createLinkHandover } from "./mcp-link-handover.mjs";
import { createMoveLease } from "./move-lease.mjs";
import { codeForCloud } from "./move-code.mjs";
import { moveLending as lendingFacts, shownFolder } from "./move-lending.mjs";
import { createMoveSession } from "./move-session.mjs";
import { createMoveStatusReport, moveStatus } from "./move-status.mjs";
import { uploadInParts } from "./backup-upload-parts.mjs";
import { createHomeAgain } from "./one-home-again.mjs";
import { awayIn, createOneHome, moveHolds, parseJournal, underWay } from "./one-home.mjs";
import { heldInProfile, movedBotsProfile, stayedProfile } from "./one-home-stayed.mjs";
import { myCloudOf } from "./cloud-list.mjs";
import { teamPlan } from "./cloud-team-plan.mjs";
import { installTeamMove } from "./team-move-main.mjs";
import { parseTeamMoves } from "./team-move.mjs";
import { installPlaceMove } from "./place-move-main.mjs";
import { createMoveAsks } from "./move-asks-main.mjs";
import { patience } from "./patient-fetch.mjs";
import nativeText from "./native-text.cjs";
import { pageOf } from "./place-page.mjs";
import { BACKGROUND_HEADERS, asleepAnswer } from "./cloud-power.mjs";

const MOVE_LABEL = "Move to My Cloud";
const COPY_LABEL = "Copy to My Cloud";
const HOME_LABEL = "Bring My Cloud home";
const KEEP_LABEL = "Bring this computer's bots home";
const ONE_BOT_LABEL = "Move one bot";
/** After My Cloud's session for one bot's move could not be opened, it is not asked for again for this long. */
const ONE_BOT_PAUSE_MS = 3 * 60_000;
const LINK_LABEL = "MausBot MCP link";
/** How long this computer's server may take to take in, or open, a backup brought from My Cloud. */
const BACKUP_MS = 60 * 60_000;
/** One part of a backup's upload to this computer's server. */
const PART_MS = 4 * 60_000;

/** This computer as the Admin knows it, the same across sign-outs and sign-ins: a hash of its own server's identity, so
 * the identity itself never leaves it. */
export function installationOf(environmentId) {
  return createHash("sha256").update(`openmausbot-installation:${environmentId}`).digest("base64url");
}

/** One home's view of the person's Cloud, from the Admin's last verified word; null while nobody is signed in. An ended
 * Cloud's `homecoming` is the computer its things come home to; `signIn`, this app's sign-in. */
/** This computer's server's answer to the move's freeze: frozen, or what still holds the move, by name ("" when it has
 * none) and what it is (server/routes/move-freeze.ts). */
export function freezeAnswer(got) {
  if (got.status === 409 && typeof got.body?.busy === "string") return { busy: got.body.busy, ...(typeof got.body.what === "string" ? { what: got.body.what } : {}) };
  if (!got.ok || got.body?.frozen !== true) throw Object.assign(new Error("OpenMausBot on this computer could not pause."), { status: got.status });
  return { frozen: true };
}

/** This computer's server is told which of its bots one of this app's moves takes away (server/bots-leaving.ts): `null`
 * once it is, or the bot another computer's move holds now. */
export async function leaveAnswer(got) {
  if (got.ok) return null;
  if (got.status === 409 && typeof got.body?.busy === "string") return { busy: got.body.busy };
  throw Object.assign(new Error("OpenMausBot on this computer did not answer. Try again in a moment."), { status: got.status });
}

export function oneHomeCloud(state) {
  const account = state?.account?.id;
  if (typeof account !== "string" || !account) return null;
  const connected = state.status === "connected", machine = connected ? state.machine ?? null : null;
  const trialOn = ["active", "ending"].includes(state.trial?.state ?? "");
  const homecoming = machine?.hold?.homecoming ?? null, mine = myCloudOf(state);
  return {
    origin: machine?.origin ?? null,
    ...(mine?.id ? { id: mine.id } : {}),
    ...(mine?.formerOrigins.length ? { formerOrigins: mine.formerOrigins } : {}),
    account,
    machine: machine?.origin ?? null,
    ready: connected && machine?.status === "ready" && Boolean(machine.origin),
    moves: connected && machine?.moves === true,
    // Single bots, when the person asks: never read by the move of everything (one-home.mjs), its lines or its offers.
    ...(connected && machine?.botMoves === true ? { botMoves: true } : {}),
    ended: connected && Boolean(machine?.hold),
    paid: connected && state.entitlement?.status === "active" && !trialOn && !teamPlan(state),
    ...(homecoming ? { homecoming: { installationId: homecoming.installationId, name: homecoming.name } } : {}),
    ...(connected && typeof state.deviceId === "string" && state.deviceId ? { signIn: state.deviceId } : {}),
    verified: connected,
  };
}

/** Whether nobody can say yet what this sign-in has: while the app reads it at its start, signs in, or can't have it checked
 * now. Never for a person who is signed out or has to sign in again. */
export const accountUnknown = (state) => !state || ["connecting", "unavailable"].includes(state.status) || (state.status === "signed-out" && state.message === "restoring");

/** Whether a person with this sign-in has no My Cloud yet and may get one: signed out, signed in with no plan (also while
 * they pay for one), or one they bought that is still being set up. False for everyone it would be wrong to offer one: in
 * a team or invited to one, a Cloud or plan of their own in any other state, and a sign-in that can't be checked now. */
export function noCloudYet(state) {
  if (!state || state.status === "signed-out") return Boolean(state) && state.message !== "restoring";
  if (state.status === "connecting") return true;
  if (state.status !== "connected" || teamPlan(state) || state.landing || state.teams?.length) return false;
  if (state.machine) return state.machine.status === "provisioning";
  const bought = state.entitlement?.plan === "pro";
  return state.purchase || (bought && state.entitlement.status === "active") ? true : !bought && !(state.clouds ?? []).some((cloud) => cloud?.managed !== false && !["checkout", "ended"].includes(cloud?.status));
}

/** How long an answer that leaves this computer where it is ("live", "unknown", none) stands before the Admin is asked
 * again about the same Cloud. */
export const GONE_ASK_MS = 10 * 60_000;

/** One home's `gone(origin)`: `ask(origin)` is the Admin's word on this account's Cloud at `origin` (cloud-account.mjs
 * `movedTo`), kept per account (`account()`): a Cloud found gone stays gone; any other answer, or a failed ask, is asked
 * again only after GONE_ASK_MS. */
export function createGoneCheck({ ask, account, now = Date.now }) {
  const asked = new Map();
  return async (origin) => {
    const who = account();
    if (!who) return null;
    const key = `${who} ${origin}`, last = asked.get(key);
    if (last?.gone) return last.gone;
    if (last && now() - last.at < GONE_ASK_MS) return null;
    asked.set(key, { at: now(), gone: null });
    const said = await ask(origin).catch(() => null);
    const gone = said === "deleted" || said === "ended" ? said : null;
    asked.set(key, { at: now(), gone });
    return gone;
  };
}

function jsonFile(file) {
  return {
    remove: () => { rmSync(file(), { force: true }); },
    read: () => { try { return JSON.parse(readFileSync(file(), "utf8")); } catch { return null; } },
    write: (value) => {
      const target = file();
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(`${target}.tmp`, JSON.stringify(value ?? null), { mode: 0o600 });
      renameSync(`${target}.tmp`, target);
    },
  };
}

async function answer(response) {
  const text = await response.text();
  try { return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null }; }
  catch { return { ok: response.ok, status: response.status, body: null }; }
}

/**
 * @param {Omit<Parameters<typeof installCloudSend>[0], "local" | "move"> & {
 *   localRequest(route: string, init?: RequestInit): Promise<Response>,
 *   account(): { state(): any, pairHome(): Promise<{ origin: string, code: string }>, exportHome(): Promise<any> } | null,
 *   journalFile(): string,
 *   tempRoot(): string,
 *   lend?(projects: string[]): Promise<unknown>,
 *   phone?: { paired(): boolean, start(): Promise<void> },
 *   openHome?(): void,
 *   openLocal?(): void,
 *   restart?(): void,
 *   version?: string,
 *   log?(line: string): void,
 *   journal?: { read(): unknown, write(value: unknown): void },
 *   openTeam?(team: { id: string, name: string }): void,
 *   teamJournal?: { read(): unknown, write(value: unknown): void },
 *   keep?: { read(): unknown, write(value: unknown): void },
 *   reportTimers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   linkTimers?: { set(work: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   other?(): null | { view(): unknown, seen(): unknown, retry(): Promise<unknown>, active(): boolean },
 *   accountsHere?(): number,
 *   clean?: import("./clean-workspace.mjs").CleanWorkspace | null,
 *   ownPlaces?(): unknown,
 *   openPlace?(place: { id: string }): void,
 *   placeJournal?: { read(): unknown, write(value: unknown): void },
 *   asksJournal?: { read(): unknown, write(value: unknown): void },
 *   linkKeyFile?(): string | null,
 *   now?(): number,
 * }} deps `now`: the clock the copy's offer reads (cloud-copy.mjs), Date.now by default. `sellsCloud`: this desktop may offer a My Cloud: it sells it, and no organization runs it. `linkKeyFile`: where this computer's own copy keeps its MausBot MCP link's secret (mcp-link-handover.mjs). `accountsHere`: how many accounts are signed in on this device: with more than one, which Cloud this computer's bots
 * belong in is the person's to say, so no first move starts by itself. `localRequest`: this computer's server, as its owner (main adds the owner's header), and only its own copy while `clean`
 * (the clean workspace) runs. `account`: the MausBot
 * Cloud sign-in (cloud-account.mjs). `journal`: where the move's journal is kept, journalFile by default; `keep`: the
 * person's choice to keep this computer's bots here, one-home-keep.json beside it by default. `openTeam`:
 * shows a team's page, where a bot moved into it from My Cloud now lives (team-move-main.mjs, whose journal is
 * `teamJournal`, team-moves.json beside this one by default). `reportTimers`: the waits of the move's report to the Admin
 * (move-status.mjs), setTimeout's by default; `linkTimers`, the MCP link handover's retries, the same. `other`: the
 * move to a server of the person's own (own-home-main.mjs): while it is chosen no move to My Cloud starts, and its line
 * is the one this computer's page shows. The rest are installCloudSend's.
 */
export function installOneHome({ localRequest: anyServer, clean = null, account, journalFile, tempRoot, lend, phone, openHome, openLocal, restart, version, log = () => {}, journal: kept, keep: keptChoice, openTeam, teamJournal,
  reportTimers, linkTimers, other = () => null, ownPlaces = () => null, openPlace, placeJournal, asksJournal, linkKeyFile = () => null, dataDir = null, accountsHere = () => 1, chooses = false, t = nativeText.englishText.t, moveLending = () => null, allowCommands = async () => false, now = Date.now, ...sendDeps }) {
  const fetchImpl = sendDeps.fetch ?? globalThis.fetch;
  const localRequest = clean ? clean.realCopy(anyServer) : anyServer;
  const onOwnCopy = (work) => (clean ? clean.holding(work) : work());
  let home = null;
  let lastInput = 0;
  const watched = new WeakSet();
  let teamMove = null;
  let botMove = null;
  let copy = null;
  // One owner session for the whole move, every pass and check and the switch: each new one is one of the Admin's codes.
  const moveSession = createMoveSession({ open: (target) => openOwnerSession(target, fetchImpl, { label: MOVE_LABEL, background: false }) });
  // The copy's own session, for its passes and checks: the move's is signed out whenever no move is under way.
  const copySession = createMoveSession({ open: (target) => openOwnerSession(target, fetchImpl, { label: COPY_LABEL, background: false }) });
  const send = installCloudSend({ ...sendDeps, t, local: (route, init) => localRequest(route, { method: init?.method ?? "GET", signal: AbortSignal.timeout(init?.timeoutMs ?? 30_000) }),
    move: () => (home?.view() === null && other()?.view() ? other() : home), teamMove: () => teamMove, botMove: () => botMove, moveSession, copy: () => copy, copySession });
  teamMove = installTeamMove({ t, ipcMain: sendDeps.ipcMain, cloudPage: sendDeps.cloudPage, pageOrigin: sendDeps.pageOrigin, confirmMove: sendDeps.confirmMove, home: sendDeps.home, account: () => account(), fetch: fetchImpl, openTeam,
    file: () => join(dirname(journalFile()), "team-move-send.json"), journalFile: () => join(dirname(journalFile()), "team-moves.json"), ...(teamJournal ? { journal: teamJournal } : {}),
    onChange: () => send.publish(), log });
  const journal = kept ?? jsonFile(journalFile);
  const keep = keptChoice ?? jsonFile(() => join(dirname(journalFile()), "one-home-keep.json"));
  /** The place opened last (home-places.mjs): a profile there is the one used, as keep takes a profile as home. */
  const lastPlace = jsonFile(() => join(dirname(journalFile()), "home-place.json"));
  /** The profile that is this computer's own copy now (one-home-stayed.mjs), or null. */
  const stayed = () => stayedProfile(journal.read());
  const status = () => moveStatus({ journal: parseJournal(journal.read()), state: account()?.state(), kept: home.keeps(), facts: home.facts(), now: Date.now(), version });
  const report = createMoveStatusReport({
    status,
    // A sign-in the Admin has ended (or that expired) only gets 401s until the person signs in again.
    signIn: () => { const state = account()?.state(); return state?.status === "reauth-required" ? null : state?.deviceId ?? null; },
    send: async (body) => (await account()?.reportMoveStatus?.(body)) === true,
    log,
    ...(reportTimers ? { timers: reportTimers } : {}),
  });
  /** When the person last typed or clicked in the window. */
  const typed = () => {
    const win = sendDeps.window?.();
    if (win && !win.isDestroyed?.() && !watched.has(pageOf(win))) {
      watched.add(pageOf(win));
      pageOf(win).on?.("before-input-event", () => { lastInput = Date.now(); });
      // A watch set up just now has seen nothing yet: it counts as a key now, never as "typed long ago".
      lastInput = Math.max(lastInput, Date.now());
    }
    return lastInput;
  };

  const local = {
    call: async (method, route, body, timeoutMs = 120_000) => answer(await localRequest(route, { method, signal: AbortSignal.timeout(timeoutMs), ...patience(timeoutMs),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })),
    async json(route) {
      const got = await local.call("GET", route);
      if (!got.ok) throw new Error("OpenMausBot on this computer did not answer. Try again in a moment.");
      return got.body;
    },
  };
  const cloudOrigin = () => journal.read()?.cloud?.origin ?? null;
  let known = null;
  /** This computer's installation (`installationOf`), once its server has said who it is; null until then. */
  const installation = async () => {
    if (known) return known;
    const id = (await local.json("/.well-known/openmausbot/environment").catch(() => null))?.environmentId;
    if (typeof id === "string" && id) known = installationOf(id);
    return known;
  };
  const target = () => {
    const client = account(), origin = cloudOrigin() ?? oneHomeCloud(client?.state())?.origin;
    if (!client || !origin) throw new Error("This computer has no My Cloud yet.");
    return { origin, grant: () => client.pairHome() };
  };

  const backupLocal = {
    // A preview unpacks the whole backup, as long as its upload may take: a big one is not cut short and taken again.
    json: (method, route, body) => local.call(method, route, body, BACKUP_MS),
    // In parts: the server ends one request that takes over five minutes to arrive, as a large backup's would.
    upload: (file, bytes) => uploadInParts(file, bytes, async (route, part) => answer(await localRequest(route, { method: "PUT", signal: AbortSignal.timeout(PART_MS), ...patience(PART_MS),
      headers: { "content-type": "application/octet-stream", "content-length": String(part.length) }, body: part })),
      { drop: (route) => localRequest(route, { method: "DELETE", signal: AbortSignal.timeout(30_000) }) }),
  };
  const again = createHomeAgain({
    async exportGrant() {
      const asked = await account()?.exportHome({ installation: (await installation()) ?? undefined });
      if (!asked) throw new Error("Sign in to MausBot Cloud first.");
      // The code goes only to the Cloud this computer moved to.
      if ("grant" in asked && asked.grant.origin !== cloudOrigin()) throw new Error("This is not the Cloud this computer moved to.");
      return asked;
    },
    open: (grant) => openOwnerSession({ origin: grant.origin, grant: async () => grant }, fetchImpl, { label: HOME_LABEL, background: false }),
    local: backupLocal,
    tempRoot: tempRoot(),
    // Copies of My Cloud kept as this computer's bots come home in a profile (one-home.mjs comeHomeIn), never deleted.
    keepDir: join(dirname(journalFile()), "My Cloud copies"),
  });
  const keepHome = createHomeAgain({
    async exportGrant() {
      // My Cloud goes on: its owner's own code, for the Cloud this computer moved to only.
      const grant = await target().grant();
      if (grant?.origin !== cloudOrigin()) throw new Error("This is not the Cloud this computer moved to.");
      return { grant };
    },
    open: (grant) => openOwnerSession({ origin: grant.origin, grant: async () => grant }, fetchImpl, { label: KEEP_LABEL, background: false }),
    local: backupLocal,
    tempRoot: tempRoot(),
    // Copies of My Cloud kept as this computer's bots come home in a profile (one-home.mjs comeHomeIn), never deleted.
    keepDir: join(dirname(journalFile()), "My Cloud copies"),
  });

  // Two computers moving into one Cloud take turns at the heavy part (server/cloud-send-lease.ts).
  const lease = createMoveLease({ session: () => moveSession.open(target()), holder: installation, log,
    label: async () => String((await local.json("/api/cloud-connections").catch(() => null))?.computer?.label ?? "") });
  // The person says which bots go, once, when there is a choice to make.
  const choice = jsonFile(() => join(dirname(journalFile()), "one-home-choice.json"));
  const botsHere = async () => choosable((await local.json("/api/bots?messages=0"))?.bots);
  const cloudTakesBots = () => { const cloud = oneHomeCloud(account()?.state()); return Boolean(cloud?.origin && (cloud.moves || cloud.botMoves) && !cloud.ended); };
  /** Everything may move there: the Admin's word on the one-time move, and no other. */
  const cloudTakesAll = () => oneHomeCloud(account()?.state())?.moves === true;
  const botMoves = jsonFile(() => join(dirname(journalFile()), "bot-moves.json"));
  botMove = createBotMove({ journal: botMoves, local, send, session: () => moveSession.open(target()), ready: cloudTakesBots, lend, log, onChange: () => send.publish(), installation, t,
    // A move of one bot elsewhere that stopped is over once the bot goes to My Cloud (placeMove, below).
    elsewhere: { going: (botId) => placeMove.going(botId), leave: (botId) => { if (placeMove.moving().includes(botId)) placeMove.cancel(botId); } },
    localFetch: (route, init) => localRequest(route, { ...init, signal: AbortSignal.timeout(120_000) }),
    lease: createMoveLease({ session: () => moveSession.open(target()), holder: installation, log, label: async () => String((await local.json("/api/cloud-connections").catch(() => null))?.computer?.label ?? "") }) });
  // One bot to a server of the person's own, or back here from one or from My Cloud (place-move-main.mjs), behind its
  // switch. A bot coming back from My Cloud, or carried to or from it, has an owner session of its own there, kept for the
  // whole move.
  const backSession = createMoveSession({ open: (place) => openOwnerSession(place, fetchImpl, { label: ONE_BOT_LABEL, background: false }), pauseMs: ONE_BOT_PAUSE_MS });
  const myCloud = () => {
    const client = account(), mine = oneHomeCloud(client?.state());
    return client && mine?.verified && mine.ready && !mine.ended && mine.origin ? { origin: mine.origin, open: () => backSession.open({ origin: mine.origin, grant: () => client.pairHome() }), done: () => { void backSession.end(); } } : null;
  };
  const placeMove = installPlaceMove({ ipcMain: sendDeps.ipcMain, cloudPage: sendDeps.cloudPage, localRequest, fetch: sendDeps.cookieFetch ?? fetchImpl, ownPlaces, cloud: myCloud, cloudTakes: cloudTakesBots, installation, openPlace, log, t,
    left: (botId, from) => { if (from === "cloud") botMove.forget(botId); },
    toCloud: { has: (botId) => botMove.moving().includes(botId), leave: (botId) => botMove.letGo(botId),
      // What a stopped move left there of the bot, once it was seen to: "silent", My Cloud didn't say that it is this
      // computer's line; "refused", it said that it isn't; null, nothing is left to see to.
      settle: async (botId) => { await botMove.settle(); const mark = send.halfway()[botId]; return !mark || mark.line ? null : mark.refused ? "refused" : "silent"; } },
    blocked: () => Boolean(home?.moving() || home?.away() || other()?.active()),
    journal: placeJournal ?? jsonFile(() => join(dirname(journalFile()), "place-moves.json")), sendState: (name) => jsonFile(() => join(dirname(journalFile()), name)),
    publish: () => tellPage(),
    more: () => ({ cloud: botMoveState().available ? "ready" : noCloudYet(account() ? account().state() : { status: "signed-out" }) ? "setup" : null, asks: asks.view().map((ask) => ({ ...ask, move: cardMove(ask.botId) })) }) });
  const tellPage = () => { const win = sendDeps.window?.(); if (win && !win.isDestroyed?.()) pageOf(win)?.send?.("place-move:changed"); };
  /** The move a card's bot is on, whichever of the two runs it, as a page draws it. */
  const cardMove = (botId) => {
    const move = botMove.of(botId), other = placeMove.views().find((view) => view.bot.id === botId && view.state !== "done") ?? null;
    // One to My Cloud that stopped for good says nothing once the bot goes elsewhere.
    if (!move || (move.stopped && other)) return other;
    return { bot: { id: botId, name: "" }, to: { key: "cloud", name: t("cloudSetup.myCloud") }, step: move.phase, cancel: false,
      state: move.stopped ? "refused" : move.failing ? "failed" : move.phase === "switch" ? "finishing" : "moving", ...(move.stopped && move.error ? { error: move.error } : {}) };
  };
  /** To My Cloud from this computer, which the move of a choice of bots does. */
  const fromHere = async (botId, key) => key === "cloud" && (await placeMove.livesOn(botId)) === "computer";
  // A bot asked in chat to move, and the person's yes on its card: from there through the moves above (move-asks-main.mjs).
  const asks = createMoveAsks({
    journal: asksJournal ?? jsonFile(() => join(dirname(journalFile()), "move-asks.json")), livesOn: placeMove.livesOn, open: placeMove.open, changed: tellPage, log, t,
    async places() {
      const { places, more, here } = await placeMove.targets();
      return [{ key: "computer", kind: "this-computer", name: here?.name ?? t("place.local"), state: "ready" },
        ...(more?.cloud && (more.cloud !== "setup" || await sendDeps.sellsCloud?.() !== false) ? [{ key: "cloud", kind: "my-cloud", name: t("cloudSetup.myCloud"), state: more.cloud }] : []), ...places];
    },
    begin: async (botId, key, code) => (await fromHere(botId, key) ? moveBots([botId], code ? { folder: false, code: true } : undefined, code ? { [botId]: code } : {}) : placeMove.begin(botId, key, code)),
    async code(botId, key, words, moving) {
      if (!await fromHere(botId, key)) return placeMove.code(botId, key, words, moving);
      const { goes, lines, said } = await codeOf([botId], words, moving);
      return goes[botId] || lines.length ? { goes: Boolean(goes[botId]), lines, said, ...(goes[botId] ? { folder: goes[botId].folder } : {}) } : null;
    },
    moving(botId) {
      const view = cardMove(botId);
      return view ? { key: view.to.key, name: view.to.name, ...(view.state === "refused" ? { refused: view.error ?? t("native.placeMove.failed", { bot: view.bot.name, place: view.to.name }) } : {}) } : null;
    },
    // A sign-in that can't be checked now says nothing; only one that was read does.
    sold: () => { const state = account()?.state(); return state?.status === "connected" && !noCloudYet(state); },
    copies: () => !cloudTakesBots() && copy.state().available,
    letGo: (botId) => { botMove.letGo(botId); placeMove.cancel(botId); },
    refuses: (from, key) => (from === "computer" ? null : placeMove.shut(key)),
    unknown: (from, key) => [from, key].includes("cloud") && accountUnknown(account()?.state()),
  });
  // The MausBot MCP link follows this computer's bots to My Cloud and back (mcp-link-handover.mjs).
  const link = createLinkHandover({
    journal: () => parseJournal(journal.read()), ended: () => oneHomeCloud(account()?.state())?.ended === true,
    // Home in a profile, the frozen copy's secret is never deleted: the link handover is given none.
    keyFile: () => (stayed() ? null : linkKeyFile()),
    handed: jsonFile(() => join(dirname(journalFile()), "mcp-link-handed.json")), open: (origin) => openOwnerSession({ origin, grant: () => target().grant() }, fetchImpl, { label: LINK_LABEL }),
    local: (method, route, body) => local.call(method, route, body, 30_000), asleep: () => sendDeps.power?.asleep?.() === true, log, ...(linkTimers ? { timers: linkTimers } : {}),
  });
  const moveLink = () => { try { return link.run(); } catch (error) { log(`mcp link: ${error?.message ?? error}`); return Promise.resolve(); } };

  home = createOneHome({
    journal,
    t,
    lease,
    ...(chooses ? { choosing: async () => choice.read()?.answered !== true && (await botsHere()).length > 1 } : {}),
    // Every run starts here: the key watch is set up before any wait asks, so a key pressed since then counts.
    cloud: () => {
      typed();
      const cloud = oneHomeCloud(account()?.state()), moved = parseJournal(journal.read());
      return cloud && (other()?.active() || (accountsHere() > 1 && (!moved || moved.phase === "back"))) ? { ...cloud, moves: false } : cloud;
    },
    send,
    local: {
      ...local,
      freeze: async (origin) => freezeAnswer(await local.call("POST", "/api/move/freeze", { cloud: origin })),
      leave: async (on) => leaveAnswer(await local.call("POST", "/api/move/leaving", { who: "cloud", to: t("cloudSetup.myCloud"), bots: on ? "all" : [] })),
      async unfreeze(options) {
        const got = await onOwnCopy(() => local.call("DELETE", "/api/move/freeze", options?.automations === "off" ? { automations: "off" } : undefined));
        if (!got.ok) throw Object.assign(new Error("OpenMausBot on this computer could not go on again."), { status: got.status });
      },
      frozen: async () => (await local.json("/api/move/freeze"))?.frozen === true,
      marker: () => local.json("/api/move/freeze"),
    },
    gone: createGoneCheck({ ask: async (origin) => (await account()?.movedTo?.(origin)) ?? null, account: () => account()?.state()?.account?.id ?? null }),
    session: () => moveSession.open(target()),
    release: () => moveSession.end(),
    lend, phone, openHome, openLocal, restart, version, log,
    again,
    keep,
    keepHome,
    installation,
    async reportMove() {
      const client = account(), mine = await installation();
      return Boolean(client?.reportMove && mine && await client.reportMove({ installation: mine }));
    },
    async reportKept() {
      const client = account(), mine = await installation();
      return Boolean(client?.reportKept && mine && await client.reportKept({ installation: mine }));
    },
    lastInput: typed,
    ownCopy: () => clean?.ownCopy() ?? true,
    // The profile that holds the bots that moved, the one open or else the one opened last (home-place.json): turning
    // keep on takes it as home (one-home-stayed.mjs).
    stays: () => (dataDir ? movedBotsProfile({ dataDir: dataDir(), running: clean?.profile() ?? null, remembered: lastPlace.read()?.profile ?? null }) : null),
    heldInProfile: () => Boolean(dataDir) && heldInProfile({ dataDir: dataDir() }),
    onChange: () => { send.publish(); report.changed(); void moveLink(); },
  });

  // Copy my bots to My Cloud (cloud-copy.mjs): whatever the Admin says about moves, and never for a computer a move's
  // journal holds (one-home.mjs moveHolds: any but a move the Admin paused before anything froze or switched), with a
  // bot that moved or is moving, or with another folder's server running.
  /** A move of this journal planned a pass, to its Cloud or to the one the send goes to now: what the send recorded since is a move's, settled parts included. */
  const movedSince = (held) => { const at = held ? Math.max(send.movedAt(held.cloud?.origin), send.movedAt()) : 0; return at > 0 && at >= (Number(held.startedAt) || 0); };
  /** The journal as it bears on a copy to the account signed in now. A move another account started and the Admin paused
   * holds nothing here a copy to this account's Cloud reads: the copy never reads that Cloud's record, and the pause lifted
   * any freeze. So it does not hold this copy back, and nothing is said of it. */
  const copyJournal = () => {
    const moving = journal.read(), cloud = oneHomeCloud(account()?.state());
    return moving?.paused === true && cloud?.account && moving.cloud?.account && moving.cloud.account !== cloud.account ? null : moving;
  };
  copy = createCloudCopy({
    store: jsonFile(() => join(dirname(journalFile()), "cloud-copy.json")),
    send: { copy: () => send.copyPass(), checkCopy: (options) => send.copyCheck(options), snapshot: () => send.snapshot() },
    cloud: () => oneHomeCloud(account()?.state()),
    // A paused move that planned a pass recorded what both sides held otherwise as settled (cloud-send-parts.mjs
    // settleDiffering): a copy would read those parts as unchanged on My Cloud and write over them at this computer's
    // next change. The journal does not say whether a pass ran, so the send is asked when a move last planned.
    // A paused move shows no line of its own (one-home.mjs view), so Settings says why the button is off, where the
    // switch its sentence names is on the page.
    held: () => { const moving = copyJournal(); return moving?.paused === true && (moveHolds(moving) || movedSince(moving)) && keepState().shown; },
    blocked: () => moveHolds(copyJournal()) || movedSince(copyJournal()) || parseTeamMoves(botMoves.read()).moves.length > 0 || placeMove.moving().length > 0 || Boolean(other()?.active()) || clean?.ownCopy() === false,
    // The one-time move starts by itself (one-home.mjs run) when the Admin lets this account move, the bots are not kept
    // here, and there is nothing to choose: its line comes then, so the offer does not.
    moveStarts: async () => {
      const cloud = oneHomeCloud(account()?.state());
      if (!cloud?.ready || !cloud.moves || cloud.ended || !cloud.origin || home.keeps()) return false;
      return !(chooses && choice.read()?.answered !== true && (await botsHere()).length > 1);
    },
    frozen: async () => (await local.json("/api/move/freeze"))?.frozen === true,
    // What a copy would carry: MausBot too, once the person wrote to it.
    bots: async () => (await local.json("/api/cloud-send?move=1"))?.items?.filter((item) => item?.kind === "bot" && !item.unspoken).length ?? 0,
    counts: async () => {
      const [items, chats] = await Promise.all([local.json("/api/cloud-send?move=1"), local.json("/api/cloud-send/chats")]);
      return countCopy(items?.items, chats?.conversations, send.forCopy());
    },
    asks: () => accountsHere() <= 1 && !home.keeps(),
    // Whether My Cloud knows a copy: its public description, read as background work (never the person using it), and
    // never while the Admin says it sleeps, which would start it. Asked only when the offer would come up otherwise, and
    // at most once an hour until it says yes (cloud-copy.mjs). My Cloud answering that it is going to sleep holds the
    // other background work too, as their own calls do.
    knows: async () => {
      const mine = oneHomeCloud(account()?.state());
      if (!mine?.origin || sendDeps.power?.asleep?.() === true) return null;
      const answer = await fetchImpl(`${mine.origin}/.well-known/openmausbot/environment`, { cache: "no-store", redirect: "error", credentials: "omit",
        signal: AbortSignal.timeout(10_000), headers: { accept: "application/json", ...BACKGROUND_HEADERS } });
      if (asleepAnswer(answer)) {
        await answer.body?.cancel?.().catch(() => {});
        sendDeps.power?.hold?.();
        return false;
      }
      const capabilities = answer.ok ? (await answer.json())?.capabilities : null;
      return Number(capabilities?.move) >= 1 && Number(capabilities?.copyChief) >= 1;
    },
    release: () => copySession.end(),
    onChange: () => send.publish(), now, log, t,
  });

  /** The switch "Keep this computer's bots on this computer": `shown` only to someone with a Cloud of their own the move
   * applies to; `moved`, turning it on brings this computer's bots home; `coming`, they are on their way past turning back. */
  const keepState = () => {
    const cloud = oneHomeCloud(account()?.state()), moving = parseJournal(journal.read());
    return { shown: Boolean(cloud?.origin) && (!moving || moving.cloud.account === cloud.account) && (cloud.moves || Boolean(moving) || home.keeps()), on: home.keeps(), moved: awayIn(moving) && moving.phase !== "keeping",
      coming: underWay(moving), ...(stayed() !== null ? { stayed: true } : {}) };
  };
  const onPage = (channel, handler) => (event, ...args) => {
    if (!sendDeps.cloudPage(event)) throw new Error(`${channel} is only available in this app's window`);
    return handler(...args);
  };
  sendDeps.ipcMain.handle("one-home:keep", onPage("one-home:keep", keepState));
  sendDeps.ipcMain.handle("one-home:keep-set", onPage("one-home:keep-set", (on) => {
    if (on === true && !keepState().shown) throw new Error(t("native.cloud.keepNoCloud"));
    if (on !== true) void botMove.drop().catch((error) => log(`bot move: ${error?.message ?? error}`));
    void home.keep(on === true).catch((error) => log(`one home: ${error?.message ?? error}`));
    return keepState();
  }));

  const localPage = (channel, handler) => (event, ...args) => {
    if (sendDeps.cloudPage(event) !== "local") throw new Error(`${channel} is only available on this computer's page`);
    return handler(...args);
  };
  const botMoveState = () => {
    const moving = parseJournal(journal.read());
    return { available: cloudTakesBots() && (!moving || moving.phase === "back") && stayed() === null, moving: botMove.moving() };
  };
  sendDeps.ipcMain.handle("cloud-send:bot-move-state", localPage("cloud-send:bot-move-state", botMoveState));
  // Asked on whichever page is open: a person just back from buying My Cloud is looking at My Cloud. The bots come from this
  // computer's own server, never from the page; the page only names which of them.
  sendDeps.ipcMain.handle("cloud-send:bot-choices", onPage("cloud-send:bot-choices", async () => ({ bots: (await botsHere()).map((bot) => ({ id: bot.id, name: bot.name })) })));
  // What moving these bots changes for them, before the person presses Move: their setup from this computer's server,
  // and what this computer lends My Cloud now.
  /** The folder, as the step named it, of each bot whose code the step last said goes along, and the lines that said so, by
   * the bot's id. */
  const agreedCode = new Map();
  async function codeOf(ids, words = t, moving = false) {
    const all = (await local.json("/api/bots?messages=0"))?.bots ?? [];
    const bots = ids.flatMap((id) => { const bot = all.find((entry) => entry?.id === id); return bot ? [{ id, folder: shownFolder(bot.cwd ?? null, homedir()), cwd: bot.cwd ?? null }] : []; });
    const mine = oneHomeCloud(account()?.state());
    const described = mine?.origin && bots.some((bot) => bot.folder) ? await fetchImpl(`${mine.origin}/.well-known/openmausbot/environment`, { cache: "no-store", redirect: "error", credentials: "omit",
      signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } }).then((said) => (said.ok && !asleepAnswer(said) ? said.json() : null)).catch(() => null) : null;
    return codeForCloud({ bots, source: { call: (method, route, body) => local.call(method, route, body) }, described, name: t("cloudSetup.myCloud"), stuck: (id) => botMove.codeStuck(id), there: (id) => botMove.codeThere(id), moving, t: words });
  }
  const askedBots = (ids) => (Array.isArray(ids) ? ids.map(String) : []).filter((id) => /^[\w-]{1,128}$/u.test(id)).slice(0, 500);
  sendDeps.ipcMain.handle("cloud-send:move-changes", localPage("cloud-send:move-changes", async (ids) => {
    const asked = askedBots(ids);
    if (!asked.length) return null;
    const got = await local.call("GET", `/api/cloud-send/changes?bots=${asked.map(encodeURIComponent).join(",")}`);
    if (!got.ok || !got.body?.facts) return null;
    const lent = await Promise.resolve().then(moveLending).catch(() => null);
    const { paths, ...facts } = got.body.facts;
    return { facts: { ...facts, folder: shownFolder(facts.folder ?? null, homedir()) },
      lending: lendingFacts({ state: lent?.state ?? null, paused: lent?.paused === true, folders: Array.isArray(paths) ? paths : [], home: homedir() }) };
  }));
  // Whether their code goes along: apart from the rest, as a large project takes a while to read. The last answer stays on
  // the page, and stands, until this one is there or fails.
  sendDeps.ipcMain.handle("cloud-send:move-code", localPage("cloud-send:move-code", async (ids) => {
    const asked = askedBots(ids);
    let goes = {};
    try {
      const code = await codeOf(asked);
      goes = code.goes;
      return { goes: Object.keys(goes).length, lines: code.lines, ...(code.said.length ? { said: code.said } : {}) };
    } catch (error) {
      log(`bot move: code not read (${error?.message ?? error})`);
      return null;
    } finally { for (const id of asked) if (goes[id]) agreedCode.set(id, goes[id]); else agreedCode.delete(id); }
  }));
  // `options`, from the move step: `folder` false keeps the bots' working folders from being lent (they were before the
  // step showed it, and are whenever it says nothing); `commands` asks main's own dialog, which defaults to Cancel, to let
  // the person's Clouds run commands here, unless they may already; `code`: the page, or the card, said that code goes
  // along. A grant that fails is said on the move's own line.
  // `agreed`: the folder of each bot whose code goes along, and the lines that said so: what the step said as Move was pressed, whatever is read of the
  // bots from here on, or what a card kept.
  async function moveBots(ids, options, agreed = Object.fromEntries(agreedCode)) {
    const code = options?.code === true ? agreed : {};
    if (!botMoveState().available) throw new Error(t("native.cloud.keepNoCloud"));
    const asked = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const bots = (await botsHere()).filter((bot) => asked.has(bot.id)).map((bot) => ({ id: bot.id, name: bot.name }));
    if (!bots.length) throw new Error(t("teamMove.refused.notABot"));
    if (bots.every((bot) => placeMove.going(bot.id))) throw new Error(t("native.placeMove.refused.elsewhere", { bot: bots[0].name, other: placeMove.going(bots[0].id) }));
    let commandsError = null;
    if (options?.commands === true) {
      const lent = await Promise.resolve().then(moveLending).catch(() => null);
      if (lent?.state?.terminal !== true) {
        await Promise.resolve().then(allowCommands).catch((error) => {
          commandsError = String(error?.message ?? error).slice(0, 300) || "?";
          log(`bot move: commands not lent (${commandsError})`);
        });
      }
    }
    choice.write({ v: 1, answered: true });
    await home.keep(true);
    botMove.start(bots, oneHomeCloud(account()?.state())?.account ?? null, { keepFolders: options?.folder !== false, code, ...(commandsError ? { commandsError } : {}) });
    for (const bot of bots) agreedCode.delete(bot.id);
    return botMoveState();
  }
  sendDeps.ipcMain.handle("cloud-send:move-bots", onPage("cloud-send:move-bots", (ids, options) => moveBots(ids, options)));
  sendDeps.ipcMain.handle("place-move:ask", localPage("place-move:ask", async (card, key) => { await asks.accept(card, key); return { accepted: true }; }));
  sendDeps.ipcMain.handle("cloud-send:move-everything", onPage("cloud-send:move-everything", () => {
    if (!cloudTakesAll()) throw new Error(t("native.cloud.keepNoCloud"));
    choice.write({ v: 1, answered: true });
    void botMove.drop().catch((error) => log(`bot move: ${error?.message ?? error}`));
    for (const botId of placeMove.moving()) placeMove.cancel(botId);
    void home.keep(false).catch((error) => log(`one home: ${error?.message ?? error}`));
    return botMoveState();
  }));
  sendDeps.ipcMain.handle("cloud-copy:state", localPage("cloud-copy:state", () => copy.state()));
  sendDeps.ipcMain.handle("cloud-copy:start", localPage("cloud-copy:start", () => { void copy.start(); return copy.state(); }));
  sendDeps.ipcMain.handle("cloud-copy:preview", localPage("cloud-copy:preview", () => copy.preview()));
  sendDeps.ipcMain.handle("cloud-copy:decline", localPage("cloud-copy:decline", () => { copy.decline(); return copy.state(); }));
  sendDeps.ipcMain.handle("cloud-copy:seen", localPage("cloud-copy:seen", () => { copy.seen(); return copy.state(); }));
  sendDeps.ipcMain.handle("cloud-send:bot-move-retry", localPage("cloud-send:bot-move-retry", (botId) => { void botMove.retry(askedBots([botId ?? ""])[0] ?? null); return botMove.view(); }));
  sendDeps.ipcMain.handle("cloud-send:open-my-cloud", localPage("cloud-send:open-my-cloud", () => { openHome?.(); }));

  return {
    ...send,
    /** A move of everything that just began stops a bot moving alone, then the page is told as before. */
    publish: () => { placeMove.sweep(); return send.publish(); },
    /** The switch "Keep this computer's bots on this computer", as Settings shows it, the person turning it, and whether
     * turning it off would move them (`takesAll`). */
    keep: { state: keepState, set: (on) => home.keep(on === true), takesAll: cloudTakesAll },
    stayed,
    /** Why the account signed in can't be left now: its move, or a bot of its own moving into a team, is under way. */
    holding: () => { const bot = teamMove.view()?.phase; return home.moving() || (bot && !["done", "failed"].includes(bot)) || botMove.moving().length || placeMove.moving().length || asks.moving() ? "moving" : null; },
    /** A move to My Cloud, its way home, or a bot's move is under way (any journal phase but done and back, unless paused): the
     * session is read every minute for it, as when the window is in front (cloud-account.mjs `attended`). */
    underWay: () => { const moving = parseJournal(journal.read()); const bot = teamMove.view()?.phase;
      return Boolean(moving && !moving.paused && !["done", "back"].includes(moving.phase)) || Boolean(bot && !["done", "failed"].includes(bot)) || botMove.moving().length > 0 || placeMove.moving().length > 0 || asks.moving(); },
    /** This computer's server says a card needs a look (server/host/move-asks-host.ts), beside what the send hears. */
    receive: (proc, message) => { if (message?.type !== "openmausbot:move-asks") return send.receive(proc, message); void asks.kick(); return true; },
    /** Goes on with the move, and with any bot moving into a team: at launch, and whenever the MausBot Cloud sign-in changes. */
    kick: () => {
      void teamMove.kick();
      void botMove.kick();
      void placeMove.kick().catch((error) => log(`place move: ${error?.message ?? error}`));
      void asks.kick();
      const cloud = oneHomeCloud(account()?.state());
      if (cloud?.ended) void botMove.back(cloud.account);
      void moveLink();
      void copy.look().catch((error) => log(`cloud copy: ${error?.message ?? error}`));
      return home.kick();
    },
    /** Home is My Cloud: this computer's own server is frozen for good. */
    away: () => home.away(),
    view: () => home.view(),
    /** The MCP link's handover, settled (tests). */
    link: moveLink,
    close: () => { link.close(); teamMove.close(); botMove.close(); placeMove.close(); asks.close(); home.close(); copy.close(); report.close(); void again.close(); void keepHome.close(); void moveSession.end(); void backSession.end(); void copySession.end(); },
    /** Copy my bots to My Cloud (cloud-copy.mjs). */
    copy,
    /** A bot moving from My Cloud into a team (team-move-main.mjs). */
    teamMove,
    placeMove,
    asks,
    oneHome: home,
    /** The journal as it is on disk. */
    journal: () => journal.read(),
    /** Where the move stands as the Admin is told it (move-status.mjs), and that report sent now if it is due. */
    moveStatus: { read: status, flush: () => report.flush() },
    /** This computer's server's freeze marker: `{ frozen, cloud? }`. */
    marker: () => local.json("/api/move/freeze"),
    lastInput: typed,
  };
}
