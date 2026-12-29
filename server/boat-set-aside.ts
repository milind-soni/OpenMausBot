// A bot's cloud computer that stopped answering is never deleted by itself: it is set aside. It is stopped (the provider
// keeps its disk), renamed so it is no longer the bot's, and a new computer is made for the bot. The old one is kept for
// DEAD_COMPUTER.setAsideKeepMs, listed in Settings → Desktops & browser → Desktops, and only then deleted
// (deleteExpiredSetAside). If the new computer cannot be made (the plan has no room for one more, say), the old one gets
// its name back and stays the bot's: nothing is lost either way.
//
// The Cloud's relay counted a stopped computer against the plan's computers at once until it was deleted, so on a plan at
// its limit the new one was refused (`at_once`) and the old one put back. Once renamed, the old one is now also set aside at
// the relay (relayAside), which frees its place until it is deleted, woken or taken back; given its name back, it is taken
// back there too.
//
// The person can take a set-aside computer back (takeBackBoat): it gets the bot's name again, and the bot's computer until
// then is stopped, renamed and set aside in its place, also at the relay (`POST /boxes/{id}/set-aside`, relayAside), which
// frees its place until it is deleted, woken or taken back (`DELETE`), so the one taken back can wake on a full plan. A relay
// from before that route answers otherwise, and counts every computer as before.
import * as boat from "./boat.ts";
import { forgetSetAsideBoatCreate } from "./boat-create-idempotency.ts";
import { cloudFailureOf } from "./boat-limit.ts";
import type { AppConfig } from "./config.ts";

/** `-set-aside-YYYY-MM-DD` after the bot's own computer name (boat.SET_ASIDE_BOAT_NAME): only characters every computer
 * name already has, and a name Settings lists as this installation's, owned by no bot. */
export async function setAsideBoatName(owner: string, at: number, options: { time?: boolean } = {}): Promise<string> {
  const iso = new Date(at).toISOString();
  // `time`: `-HHMMSS` (UTC) after the date, for a take-back's computer, so it never carries the name of the one taken back,
  // set aside the same day: the provider does not say whether two computers may share a name.
  return `${await boat.boatNameFor(owner)}-set-aside-${iso.slice(0, 10)}${options.time ? `-${iso.slice(11, 19).replaceAll(":", "")}` : ""}`;
}

/** `set-aside`: the old computer is stopped and renamed, and the bot has `newBoxId`; `relay`: what the relay said to setting
 * it aside there. `stop-refused`: nothing was changed. `still-running`: the provider took the stop, but the computer ran on, so
 * nothing else was done with it; it is still the bot's.
 * `rename-failed`: the old computer was stopped but keeps its name, so it is still the bot's and wakes on its next use.
 * `no-room`: the plan has no room for a new computer; `create-failed`: the new one could not be made. In both, the old one
 * got its name back (`restored`), or, when even that failed, it is still set aside and the bot has no computer. `relayBack`: the
 * relay did not confirm that the one with its name back is no longer set aside there. */
export type SetAsideOutcome =
  | { kind: "set-aside"; newBoxId: string; name: string; relay: RelayAside }
  | { kind: "stop-refused" | "still-running" | "rename-failed" }
  | { kind: "no-room" | "create-failed"; restored: boolean; reason: string; relayBack?: true };

export interface SetAsideDeps {
  log(line: string): void;
  /** Makes the bot's new computer; boat.provisionBoat unless a test plays it. */
  provision?(cfg: AppConfig, owner: string): Promise<{ boxId: string }>;
  /** Tells the Cloud's relay the computer is set aside (`true`) or taken back (takeBackBoat); relayAside unless a test plays it. */
  aside?(cfg: AppConfig, boxId: string, on: boolean): Promise<RelayAside>;
  /** How long a stop is waited for before the rename (STOP_WAIT_MS). */
  stopWaitMs?: number;
}

/** `done`; `unsupported`: a relay from before the route, which counts the computer as before; `refused` (the computer is not
 * stopped, the Cloud has as many set aside as it may, or no answer came); `skipped`: not a computer the plan includes. */
export type RelayAside = "done" | "unsupported" | "refused" | "skipped";

/** The Cloud's relay frees a set-aside computer's place under the plan's computers at once, or counts it again. Only for the
 * plan's own computers; never fatal by itself. */
export async function relayAside(cfg: AppConfig, boxId: string, on: boolean, log: (line: string) => void = () => {}): Promise<RelayAside> {
  if (boat.boatAccount(cfg)?.included !== true) return "skipped";
  const what = on ? "set it aside" : "take it back";
  try {
    const answer = await boat.boatFetch(cfg, `/sandboxes/${boxId}/set-aside`, { method: on ? "POST" : "DELETE", signal: AbortSignal.timeout(20_000) });
    if (answer.ok) { await answer.body?.cancel().catch(() => undefined); return "done"; }
    const code = (await answer.json().catch(() => null) as { code?: unknown } | null)?.code;
    // Before the route the relay answered 403 `not_available` for any action it did not know.
    const unsupported = answer.status === 404 || answer.status === 405 || code === "not_available";
    log(`cloud computer ${boxId}: the relay did not ${what} (${answer.status}${typeof code === "string" ? ` ${code}` : ""})${unsupported ? "; it holds its place as before" : ""}`);
    return unsupported ? "unsupported" : "refused";
  } catch (error) {
    log(`cloud computer ${boxId}: the relay did not ${what}: ${error instanceof Error ? error.message : String(error)}`);
    return "refused";
  }
}

/** How long a stop is waited for before the rename: the provider may refuse a change to a computer still archiving. */
const STOP_WAIT_MS = 60_000;
const POLL_MS = 2_500;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** True once the computer has `name`: a rename that failed or got no answer is read back, since it may have been done. */
const rename = async (cfg: AppConfig, boxId: string, name: string): Promise<boolean> => {
  try {
    const renamed = await boat.boatFetch(cfg, `/sandboxes/${boxId}`, { method: "PATCH", body: JSON.stringify({ name }), signal: AbortSignal.timeout(30_000) });
    await renamed.body?.cancel().catch(() => undefined);
    if (renamed.ok) return true;
  } catch { /* read back below */ }
  // A read that fails too is tried again: a rename that was done is never taken for one that was not.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(POLL_MS);
    const seen = await boat.inspectBoatIdentity(cfg, boxId);
    if (seen.available) return seen.identity?.name === name;
  }
  return false;
};

/** Stops the computer and waits, up to `waitMs`, until the provider reports it stopped, broken or gone. One still
 * `archiving` then, or that could not be read, counts as stopped: the provider decides at the rename. */
async function stopAndWait(cfg: AppConfig, boxId: string, waitMs = STOP_WAIT_MS): Promise<"stopped" | "refused" | "running"> {
  try {
    const stopped = await boat.boatFetch(cfg, `/sandboxes/${boxId}/stop`, { method: "POST", signal: AbortSignal.timeout(30_000) });
    await stopped.body?.cancel().catch(() => undefined);
    // 409: already stopping or stopped.
    if (!stopped.ok && stopped.status !== 409) return "refused";
  } catch {
    return "refused";
  }
  let running = false;
  for (const deadline = Date.now() + waitMs; Date.now() < deadline;) {
    const seen = await boat.inspectBoatIdentity(cfg, boxId);
    if (seen.available) {
      if (!seen.identity || seen.identity.state === "archived" || seen.identity.state === "error") return "stopped";
      running = !boat.SLEEPING_BOAT_STATES.has(seen.identity.state);
    }
    await pause(POLL_MS);
  }
  return running ? "running" : "stopped";
}

/** A rename tried a few times: one that is not done leaves a computer without the name it should have. */
async function renameRetried(cfg: AppConfig, boxId: string, name: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await pause(POLL_MS);
    if (await rename(cfg, boxId, name)) return true;
  }
  return false;
}

/** Stop, rename, set aside at the relay, then make the new computer. Never sends a DELETE for `target`. */
export async function setAsideBoat(cfg: AppConfig, owner: string, target: { boxId: string; name: string }, setAsideName: string, deps: SetAsideDeps): Promise<SetAsideOutcome> {
  const provision = deps.provision ?? (async (config: AppConfig, bot: string) => ({ boxId: String((await boat.provisionBoat(config, bot, "")).boxId) }));
  const aside = deps.aside ?? ((config: AppConfig, boxId: string, on: boolean) => relayAside(config, boxId, on, deps.log));
  const stop = await stopAndWait(cfg, target.boxId, deps.stopWaitMs);
  if (stop !== "stopped") return { kind: stop === "refused" ? "stop-refused" : "still-running" };
  // The create receipt goes first: were it kept, the next create would find this computer again and name it back. A
  // computer that keeps its name needs no receipt to be found.
  forgetSetAsideBoatCreate(target.boxId);
  if (!(await rename(cfg, target.boxId, setAsideName))) return { kind: "rename-failed" };
  boat.forgetBoatId(target.boxId);
  // Before the create: on a plan at its limit, its freed place is the new computer's.
  const relay = await aside(cfg, target.boxId, true);
  try {
    const made = await provision(cfg, owner);
    return { kind: "set-aside", newBoxId: made.boxId, name: setAsideName, relay };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Tried a few times: a set-aside computer whose name cannot be given back leaves the bot with none.
    const restored = await renameRetried(cfg, target.boxId, target.name);
    // A refusal may have been a lost answer: taken back there too.
    const relayBack = restored && (relay === "done" || relay === "refused") && await aside(cfg, target.boxId, false) === "refused";
    if (!restored) deps.log(`cloud computer ${owner}: ${target.boxId} was set aside as ${setAsideName}, but no new computer could be made and its name could not be given back: ${reason}`);
    return { kind: cloudFailureOf(error).limit?.reason === "at_once" ? "no-room" : "create-failed", restored, reason, ...(relayBack ? { relayBack: true as const } : {}) };
  }
}

/** `taken-back`: the set-aside computer has the bot's name again, and the bot's computer until then (if it had one) is stopped
 * and set aside under `asideName`. `stop-refused`: nothing was changed. `rename-failed` and `relay-refused` (the relay would not
 * free the bot's computer's place, so on a plan at its limit the bot could not wake the one taken back): every change was
 * undone, but the bot's computer was stopped if `stopped`. `stuck`: a name could not be given back, so the bot has no computer
 * until its next use makes one; both computers are kept, set aside. Never sends a DELETE. */
export type TakeBackOutcome = { kind: "taken-back" | "stop-refused" | "rename-failed" | "relay-refused" | "stuck"; stopped?: true;
  /** The set-aside computer was taken back at the relay and could not be set aside there again: it counts there meanwhile. */
  counted?: true };

/** A take-back of a computer the provider reports broken (`error`): refused before anything is changed. */
export const TAKE_BACK_BROKEN = "The provider reports this cloud desktop broken, so it can't be used again.";

/** Why a take-back did not happen, and what it left: said to the person in Settings. Every sentence is true in its branch. */
export const TAKE_BACK_WORDS = {
  stopRefused: "The bot's cloud desktop would not stop",
  notSwapped: "The cloud desktops could not be swapped",
  nothingChanged: ", so nothing was changed.",
  stopped: "The bot's cloud desktop was stopped and stays its own, with its files; it wakes again on its next use.",
  counted: "The set-aside cloud desktop counts toward the plan's computers at once until MausBot sets it aside again, within the hour.",
  stuck: "The cloud desktops could not be swapped: both are now set aside with their files, each kept until the date shown beside it, and this bot gets a new cloud desktop on its next use. Use again makes either one its desktop.",
  again: "Try again in a minute.",
};
export const takeBackRefused = (outcome: TakeBackOutcome): string => {
  if (outcome.kind === "stuck") return TAKE_BACK_WORDS.stuck;
  const lead = outcome.kind === "stop-refused" ? TAKE_BACK_WORDS.stopRefused : TAKE_BACK_WORDS.notSwapped;
  return [!outcome.stopped && !outcome.counted ? `${lead}${TAKE_BACK_WORDS.nothingChanged}` : `${lead}.`,
    ...(outcome.stopped ? [TAKE_BACK_WORDS.stopped] : []), ...(outcome.counted ? [TAKE_BACK_WORDS.counted] : []), TAKE_BACK_WORDS.again].join(" ");
};

/** The bot's computer now: `dead` when the provider reports it broken (it is not stopped, only renamed). */
export type TakeBackCurrent = { boxId: string; name: string; state?: string; dead?: boolean };

/** Gives a set-aside computer its bot's name (`botName`) back, setting the bot's `current` computer aside in its place. In
 * this order, so the relay never counts more set aside than before and no two computers have the bot's name at once: the
 * set-aside one is taken back at the relay, the current one stopped (its browser closed first, as a sleep does), renamed and
 * set aside there, then the set-aside one renamed. */
export async function takeBackBoat(cfg: AppConfig, botName: string, target: { boxId: string; name: string }, current: TakeBackCurrent | null,
  asideName: string, deps: SetAsideDeps): Promise<TakeBackOutcome> {
  const aside = deps.aside ?? ((config: AppConfig, boxId: string, on: boolean) => relayAside(config, boxId, on, deps.log));
  let stopped = false;
  await aside(cfg, target.boxId, false);
  const undo = async (kind: TakeBackOutcome["kind"], renamed: boolean): Promise<TakeBackOutcome> => {
    const said = async (outcome: TakeBackOutcome["kind"]): Promise<TakeBackOutcome> => ({ kind: outcome, ...(stopped ? { stopped: true as const } : {}),
      ...(await aside(cfg, target.boxId, true) === "refused" ? { counted: true as const } : {}) });
    if (renamed && current) {
      if (!(await renameRetried(cfg, current.boxId, current.name))) {
        deps.log(`cloud computer ${current.boxId}: it was set aside as ${asideName} for ${target.boxId}, which could not be taken back, and its name could not be given back`);
        return said("stuck");
      }
      if (!current.dead) await aside(cfg, current.boxId, false);
    }
    return said(kind);
  };
  if (current) {
    if (!current.dead) {
      if (current.state === undefined || !boat.SLEEPING_BOAT_STATES.has(current.state)) {
        try {
          await boat.stopBoat(cfg, current.boxId);
        } catch (error) {
          // 409: already stopping or stopped.
          if ((error as { status?: number }).status !== 409) return undo("stop-refused", false);
        }
        stopped = true;
      }
      // Until it reads stopped: the relay sets aside only a computer the provider says is stopped or stopping.
      for (const deadline = Date.now() + STOP_WAIT_MS; Date.now() < deadline;) {
        const seen = await boat.inspectBoatIdentity(cfg, current.boxId);
        if (seen.available && seen.identity?.state === "archived") break;
        await pause(POLL_MS);
      }
    }
    forgetSetAsideBoatCreate(current.boxId);
    if (!(await rename(cfg, current.boxId, asideName))) return undo("rename-failed", false);
    boat.forgetBoatId(current.boxId);
    // A relay that refuses would leave both counted: on a plan at its limit, the one taken back could not wake. A broken
    // computer the relay frees by itself (it holds no place once dead long enough), and it could not be set aside there.
    if (!current.dead && await aside(cfg, current.boxId, true) === "refused") return undo("relay-refused", true);
  }
  if (!(await renameRetried(cfg, target.boxId, botName))) return undo("rename-failed", true);
  boat.forgetBoatId(target.boxId);
  return { kind: "taken-back" };
}

/** Deletes a set-aside computer whose time is up: only while it is still there under the name it was set aside with (a
 * person who renamed it took it back). `kept`: it could not be read, so it is tried again later. */
export async function deleteExpiredSetAside(cfg: AppConfig, record: { boxId: string; name: string }): Promise<"deleted" | "gone" | "renamed" | "kept"> {
  const seen = await boat.inspectBoatIdentity(cfg, record.boxId);
  if (!seen.available) return "kept";
  if (!seen.identity) return "gone";
  if (seen.identity.name !== record.name || !boat.SET_ASIDE_BOAT_NAME.test(seen.identity.name)) return "renamed";
  // Awake or waking (the person opened it, and may be working on it): looked at again on a later pass, never deleted under
  // them. A stopped or broken one goes.
  if (!["archived", "archiving", "error", "cancelled"].includes(seen.identity.state)) return "kept";
  // No owner: the deletion of a set-aside computer never holds up its bot's new one.
  await boat.requestRecordedBoatDeletion(cfg, { boxId: record.boxId, name: record.name, ownerBotId: null });
  return "deleted";
}
