// The one-time move that makes a server of the person's own their only home, as My Cloud is: chosen once on that server's
// circle ("Make … my home"), then run by one-home.mjs over cloud-send.mjs, which carry everything, stop this computer for
// good and switch on there what was on here, so no routine ever runs in two places. Every pass goes over this window's own
// sign-in at that server, as the person's: never a sign-in of its own, and never signed out here.
//
// Security: only a server that says this sign-in is its one owner's (server/own-home.ts) is ever chosen or written to, and
// the choice is bound to that server's identity, so another server behind the same address takes nothing of this
// computer's and is never lent it.
import { createCloudSend } from "./cloud-send.mjs";
import { freezeAnswer } from "./one-home-main.mjs";
import { awayIn, createOneHome, parseJournal } from "./one-home.mjs";
import nativeText from "./native-text.cjs";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const ORIGIN = /^https?:\/\/[^/\s]+$/u;
const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** How long a server's word on who owns it is kept for the rail. */
export const OWNER_KNOWN_MS = 10 * 60_000;
/** How long a server that did not say who owns it is left alone before it is asked again. */
export const OWNER_RETRY_MS = 60_000;
/** How long the chosen home's own word is trusted: its automatic lending stops within a minute when others sign in there. */
export const SAVED_HOME_OWNER_MS = 50_000;
/** A chosen move that could not begin (this computer's server did not answer) looks again this often. */
const START_RETRY_MS = 30_000;

const tagged = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });

async function answer(response) {
  const text = await response.text();
  try { return { ok: response.ok, status: response.status, body: text ? JSON.parse(text) : null }; }
  catch { return { ok: response.ok, status: response.status, body: null }; }
}

/** The person's choice of home, read back; null when there is none or it is damaged. */
export function parseChoice(value) {
  if (!record(value) || value.v !== 1 || typeof value.id !== "string" || typeof value.origin !== "string" || !ORIGIN.test(value.origin)
    || typeof value.environmentId !== "string" || !ENVIRONMENT_ID.test(value.environmentId) || typeof value.name !== "string" || !value.name.trim()) return null;
  return value;
}

/** A saved place that is a server the person connected by hand: never This computer, My Cloud or a team's Cloud. */
export const handSaved = (entry) => record(entry) && entry.kind === "remote" && typeof entry.origin === "string" && !entry.home && !entry.team && !entry.cloud;

/**
 * This window's sign-in at a server, as one request after another: the session cookie, same-origin. `who()` is that
 * server's word on it: its identity, and whether it is this person's own.
 * @param {{ origin: string }} place
 * @param {typeof fetch} fetchImpl
 */
export function serverRequests(place, fetchImpl) {
  const request = (method, route, { timeoutMs = 120_000, ...init } = {}) => fetchImpl(`${place.origin}${route}`, {
    method, redirect: "error", credentials: "include", cache: "no-store", signal: AbortSignal.timeout(timeoutMs), ...init,
    headers: { accept: "application/json", origin: place.origin, ...init.headers },
  });
  return {
    request,
    /** `timeoutMs`: how long this request may take, sized to the work it asks for. */
    call: async (method, route, body, options) => answer(await request(method, route, { ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })),
    async who() {
      const [session, described] = await Promise.all([request("GET", "/api/auth/session").then(answer), request("GET", "/.well-known/openmausbot/environment").then(answer)]);
      const signedIn = session.ok && session.body?.kind === "session";
      return { signedIn, own: signedIn && session.body.own === true, environmentId: typeof described.body?.environmentId === "string" ? described.body.environmentId : null,
        takesMove: Number(described.body?.capabilities?.move) >= 1, status: session.status };
    },
  };
}

/** The move's session at the chosen server: this window's own sign-in, checked to be its owner's, at the server chosen. */
export async function openServerSession(chosen, fetchImpl, t = nativeText.englishText.t) {
  const server = serverRequests(chosen, fetchImpl);
  const who = await server.who();
  if (!who.signedIn) throw tagged(t("native.home.signedOut", { name: chosen.name }), "signed_out", { status: who.status === 403 ? 403 : 401 });
  if (who.environmentId !== chosen.environmentId) throw tagged(t("native.home.serverChanged", { name: chosen.name }), "other_server");
  if (!who.own) throw tagged(t("native.home.otherPeople", { name: chosen.name }), "not_own");
  return {
    call: server.call,
    upload: async (route, bytes, type) => answer(await server.request("POST", route, { headers: { "content-type": type }, body: bytes })),
    fetch: (route, init = {}) => server.request(init.method ?? "GET", route, { ...init, headers: init.headers ?? {} }),
    close: async () => {},
  };
}

function jsonStore(store) {
  return { read: () => { try { return store.read(); } catch { return null; } }, write: (value) => store.write(value) };
}

/**
 * @param {{
 *   localRequest(route: string, init?: RequestInit): Promise<Response>,
 *   fetch: typeof fetch,
 *   environments(): any[],
 *   handoff(what: { kind: string, [key: string]: unknown }): Promise<any>,
 *   journal: { read(): unknown, write(value: unknown): void },
 *   choice: { read(): unknown, write(value: unknown): void },
 *   sendState: { read(): unknown, write(value: unknown): void },
 *   cloudJournal(): unknown,
 *   lend?(projects: string[], place: any): Promise<unknown>,
 *   phone?: { paired(): boolean, start(): Promise<void> },
 *   openHome?(place: any): void,
 *   lastInput?(): number,
 *   version?: string,
 *   onChange?(place?: { id: string, name: string, origin: string }): void,
 *   now?(): number,
 *   log?(line: string): void,
 * }} deps `localRequest`: this computer's server, as its owner. `fetch`: this window's own requests, with its sign-ins.
 * `handoff`: this computer's server's private port, which hands a moving secret to main alone. `cloudJournal()`: the move
 * to My Cloud's journal: while it is under way or done, no server of the person's own is chosen.
 */
export function installOwnHome({ localRequest, fetch: fetchImpl, environments, handoff, journal: journalStore, choice: choiceStore, sendState, cloudJournal, lend, phone, openHome, lastInput,
  version, onChange = () => {}, now = Date.now, log = () => {}, t = nativeText.englishText.t }) {
  const journal = jsonStore(journalStore), choice = jsonStore(choiceStore);
  const chosen = () => parseChoice(choice.read());
  const placeOf = (picked = chosen()) => (picked ? environments().find((entry) => handSaved(entry) && entry.origin === picked.origin) ?? null : null);
  const owners = new Map();

  const local = {
    call: async (method, route, body) => answer(await localRequest(route, { method, signal: AbortSignal.timeout(120_000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })),
    async json(route) {
      const got = await local.call("GET", route);
      if (!got.ok) throw new Error(t("native.home.localNoAnswer"));
      return got.body;
    },
  };
  const send = createCloudSend({
    local: (route, init) => localRequest(route, { method: init?.method ?? "GET", signal: AbortSignal.timeout(init?.timeoutMs ?? 30_000) }),
    cloud: {
      origin: () => chosen()?.origin ?? null,
      asleep: () => false,
      read: (route) => serverRequests(chosen(), fetchImpl).request("GET", route),
      open: () => openServerSession(chosen(), fetchImpl, t),
    },
    handoff,
    store: jsonStore(sendState),
    onChange: () => onChange(),
    t,
  });
  /** The chosen server as the move sees a Cloud: always ready, and ended only once it is forgotten in this app. Before the
   * switch that ends the move before anything runs there; after it, this computer's own copy opens again and nothing is
   * asked of that server. Once the move is done the bots' files stay there: this copy is never deleted, so a later pass
   * must not send them again. */
  const target = () => {
    const picked = chosen();
    if (!picked) return null;
    return { origin: picked.origin, account: `own:${picked.environmentId}`, machine: picked.origin, ready: true, moves: true, paid: false, name: picked.name,
      ended: !placeOf(picked) };
  };
  async function unfreeze(options) {
    const got = await local.call("DELETE", "/api/move/freeze", options?.automations === "off" ? { automations: "off" } : undefined);
    if (!got.ok) throw Object.assign(new Error(t("native.home.localResumeFailed")), { status: got.status });
  }
  const home = createOneHome({
    // A move's journal belongs to a chosen server. Once Use this computer instead let the server go, a run still in flight
    // can't write one back.
    journal: { read: () => journal.read(), write: (value) => { if (value === null || chosen()) journal.write(value); } },
    cloud: target,
    send: {
      move(options) {
        const done = parseJournal(journal.read())?.phase === "done";
        return send.send({ reason: "move", final: options?.final === true, ...(options?.files === false || done ? { files: false } : {}) });
      },
      check: () => send.check(), switches: () => send.switches(), snapshot: () => send.snapshot(),
    },
    local: {
      ...local,
      freeze: async (origin) => freezeAnswer(await local.call("POST", "/api/move/freeze", { cloud: origin, place: chosen()?.name })),
      unfreeze,
      frozen: async () => (await local.json("/api/move/freeze"))?.frozen === true,
    },
    session: () => openServerSession(chosen(), fetchImpl, t),
    ...(lend ? { lend: (projects) => lend(projects, placeOf()) } : {}),
    ...(phone ? { phone } : {}),
    openHome: () => { const place = placeOf(); if (place) openHome?.(place); },
    ...(lastInput ? { lastInput } : {}),
    ...(version ? { version } : {}),
    onChange: () => onChange(),
    log,
    t,
  });

  /** The asks under way, one per server. */
  const asking = new Map();
  /** The server's own word on whether this window's sign-in there is its one owner's, kept OWNER_KNOWN_MS. A server that
   * did not say is left alone for OWNER_RETRY_MS. */
  function owner(place) {
    const pending = asking.get(place.id);
    if (pending) return pending;
    const ask = (async () => {
      try {
        const who = await serverRequests(place, fetchImpl).who();
        const known = { own: who.own && who.takesMove && who.environmentId !== null, environmentId: who.environmentId, at: now() };
        const before = owners.get(place.id);
        owners.set(place.id, known);
        if (before?.own !== known.own || (known.own && before?.environmentId !== known.environmentId)) onChange(place);
        return known;
      } catch (error) {
        log(`own home: ${place.name} did not say who owns it (${error?.message ?? error})`);
        const before = owners.get(place.id);
        owners.set(place.id, { own: false, environmentId: null, at: now(), unanswered: true });
        if (before?.own) onChange();
        return { own: false, environmentId: null, at: now() };
      } finally {
        asking.delete(place.id);
      }
    })();
    asking.set(place.id, ask);
    return ask;
  }
  const owns = (place) => {
    const known = handSaved(place) ? owners.get(place.id) : null, picked = chosen();
    const savedHome = picked && place.origin === picked.origin;
    return Boolean(known?.own) && now() - known.at < OWNER_KNOWN_MS && (!savedHome || known.environmentId === picked.environmentId);
  };
  const moving = () => { const kept = parseJournal(journal.read()); return Boolean(kept) && kept.phase !== "back"; };
  // Home in a profile (one-home-stayed.mjs) counts too: its frozen copy is no copy to move from.
  const cloudMoving = () => { const kept = parseJournal(cloudJournal()); return Boolean(kept) && (kept.phase !== "back" || typeof kept.profile === "string"); };
  let retry = null;
  /** A move's journal with no server chosen, while this computer's own copy is open, is what Use this computer instead
   * left behind when its journal write failed. It is let go of, so no move counts as under way. A frozen copy keeps its
   * journal. */
  async function letGoOfLeftover() {
    if (chosen() || !moving() || home.busy()) return;
    const open = await local.json("/api/move/freeze").then((said) => said?.frozen !== true, () => false);
    if (!open || chosen() || !moving() || home.busy()) return;
    journal.write(null);
    log("own home: let go of a move's journal left without its server");
    onChange();
  }
  /** Goes on with the move; a choice whose server was forgotten here before anything ran there is let go of, and one whose
   * move could not begin yet begins once it can. */
  async function kick() {
    if (retry) { clearTimeout(retry); retry = null; }
    await letGoOfLeftover();
    await home.kick();
    const picked = chosen();
    if (!picked) return void await letGoOfLeftover();
    if (moving()) return;
    if (!placeOf(picked)) { choice.write(null); onChange(); return; }
    retry = setTimeout(() => { retry = null; void kick().catch((error) => log(`own home: ${error?.message ?? error}`)); }, START_RETRY_MS);
    retry.unref?.();
  }

  return {
    kick,
    view: () => home.view(),
    seen: () => home.seen(),
    retry: () => home.retry(),
    busy: () => home.busy(),
    /** Home is the chosen server: its switch happened. */
    away: () => home.away(),
    /** A server of the person's own is chosen as home: no move to My Cloud starts. */
    active: () => Boolean(chosen()),
    /** The chosen server's address while home is there: This computer is no place of its own then. */
    origin: () => (home.away() ? chosen()?.origin ?? null : null),
    /** The move under way, by its phase and the server's name: this computer's own screen says it while it is stopped. */
    underWay() {
      const kept = parseJournal(journal.read()), picked = chosen();
      return kept && picked && !awayIn(kept) && kept.phase !== "back" ? { phase: kept.phase, name: picked.name } : null;
    },
    /** The chosen server while home is there: this computer is lent to it as it is to My Cloud. */
    home() {
      const picked = chosen(), place = placeOf(picked);
      return picked && place && home.away() ? { id: place.id, origin: picked.origin, environmentId: picked.environmentId, name: place.name } : null;
    },
    /** A server connected by hand whose own word, fresh, is that it is this person's alone (read again now and then,
     * `refresh`); for the chosen home also that the same environment still answers, never another server at its address. */
    owns,
    /** A server whose circle may offer "Make … my home": theirs alone, and no move under way or done, to it or to My Cloud. */
    offers(place) {
      return !moving() && !chosen() && !cloudMoving() && owns(place);
    },
    /** Asks each server connected by hand who owns it, unless it said so lately; the chosen home is asked again within
     * a minute, so gaining other people stops this computer's automatic lending. */
    refresh() {
      const picked = chosen();
      for (const place of environments().filter(handSaved)) {
        const known = owners.get(place.id), lessSure = picked && place.origin === picked.origin ? SAVED_HOME_OWNER_MS : OWNER_KNOWN_MS;
        if (!known || now() - known.at >= (known.unanswered ? OWNER_RETRY_MS : lessSure)) void owner(place);
      }
    },
    /** The person chose this server as their home: asked once more, then the move starts. */
    async start(id) {
      const place = environments().find((entry) => entry.id === id && handSaved(entry));
      if (!place) throw new Error(t("native.home.serverGone"));
      if (moving() || chosen()) throw new Error(t("native.home.alreadyMoving"));
      if (cloudMoving()) throw new Error(t("native.home.movingToCloud"));
      const who = await serverRequests(place, fetchImpl).who().catch(() => null);
      if (!who?.signedIn) throw new Error(t("native.home.signedOut", { name: place.name }));
      if (!who.own) throw new Error(t("native.home.personalServerOnly", { name: place.name }));
      if (!who.takesMove || !who.environmentId) throw new Error(t("native.home.updateServer", { name: place.name }));
      if (home.busy()) await home.kick();
      if (moving() || chosen()) throw new Error(t("native.home.alreadyMoving"));
      choice.write({ v: 1, id: place.id, origin: place.origin, environmentId: who.environmentId, name: place.name, at: now() });
      onChange();
      void kick().catch((error) => log(`own home: ${error?.message ?? error}`));
      return { started: true };
    },
    /** The person chose, on this computer's screen while home is the chosen server, to use this computer instead: its own
     * copy opens as it was at the move, with every automation off (they may still run on that server), and the choice is
     * let go of, so "Make … my home" is offered again. What was done on that server since stays there. Refused while a
     * move or send is under way, or home is not that server; nothing changes when the copy can't open. */
    async useHere() {
      if (!home.away() || home.busy()) return false;
      await unfreeze({ automations: "off" });
      if (retry) { clearTimeout(retry); retry = null; }
      choice.write(null);
      journal.write(null);
      log("own home: this computer's own copy is open again, with every automation off");
      onChange();
      void kick().catch((error) => log(`own home: ${error?.message ?? error}`));
      return true;
    },
    close() { if (retry) clearTimeout(retry); retry = null; home.close(); },
    journal: () => journal.read(),
    /** The person's choice, as kept. */
    chosen,
  };
}
