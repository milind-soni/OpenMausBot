import { type ServerToolText } from "../../shared/server-text.ts";
// When the AI a bot runs on reaches its usage limit, or is signed out, the bot carries on with a backup the person chose
// until that limit resets or the AI is signed in again, without anyone being asked, and the person hears it once
// for that stretch. What is held (an engine's limit on the reset clock, one model's own limit, a sign-in that expired)
// is saved, so every new turn and thread of every bot starts on the AI that carries on, a restart included.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { approvalModeFor, modelSwitchNeedsAsk, type ApprovalMode } from "../../shared/approval-mode.ts";
import { antigravityAllowanceLabel } from "../../shared/antigravity-quota.ts";
import type { RecoveryUse } from "../../shared/recovery-compatibility.ts";
import { writeFileAtomic } from "../atomic.ts";
import { recoveryCapabilityError, withOfferedReasoning } from "../automatic-recovery.ts";
import { noticeTool } from "../chat-notices.ts";
import type { InstanceConfigMap, ProviderAdapter, RuntimeEvent } from "../contracts.ts";
import { readyToRun, signedOut as statusSignedOut, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { engineFailureKind } from "../drivers/engine-errors.ts";
import { classifyError } from "../drivers/retry.ts";
import { billsEachUse, failoverLine, limitBackupAllowed, recoveryPolicy, signedOutLine, type LimitFailover } from "../limit-failover.ts";
import { LimitNotices, limitNoticeText, signedOutNoticeText } from "../limit-notices.ts";
import { UNNAMED_LIMIT_MS } from "../limit-resets.ts";
import { redactSecretsInText } from "../redact.ts";
import type { ModelSelection } from "../../shared/wire.ts";

/** What a usage limit refused (the runtime error's `limit`): the account on that engine, one model's own window, or
 * one model's extra usage credits. */
export type LimitScope = "engine" | "model" | "credits";
/** Why another AI carries on: one of those limits, or the AI's sign-in expired. */
export type TakeoverScope = LimitScope | "signed-out";
export type BackupRefusal = {
  selection: ModelSelection;
  scope: TakeoverScope;
  /** Provider facts kept so removing the refused provider from config never disqualifies unrelated backups. */
  driverKind?: string;
  payPerUse?: true;
  /** All model IDs sharing the refused allowance, so sibling models stay excluded if the hold expires while queued. */
  models?: string[];
};

/** A model's own limit holds that model at most this long before it is tried again, in case its window ended early. */
export const MODEL_HOLD_MS = 6 * 60 * 60_000;
/** A signed-out AI is tried again by a new turn no sooner than this after its last refusal, in case it signed in again
 * some way this server did not see; a finished sign-in in the app, or a turn on it that works, ends the hold at once. */
export const SIGNED_OUT_RECHECK_MS = UNNAMED_LIMIT_MS;
/** A sign-out's first notice to a bot stands until the AI is signed in again or works. */
const SIGNED_OUT_STRETCH_MS = 30 * 24 * 60 * 60_000;
/** Refusals never end a sign-out's stretch, so the person is told again this often, once across all bots. */
export const SIGNED_OUT_REPEAT_MS = 24 * 60 * 60_000;
const EVERY_BOT = "every-bot";

/** A model held by its own limit: until when, when the limit said it resets, and which limit it is. */
export interface ModelHold { until: number; resetsAt?: number; scope: "model" | "credits" }
/** A hold as kept, with the refusal that wrote it: one refusal holds every id of one allowance (a thread's agent default
 * and the model it resolves to, or the models a meter covers), and a turn that works frees those ids and no others. */
type HeldModel = ModelHold & { refusal: string }

export type BackupSkip = "not-configured" | "not-ready" | "limited" | "model-held" | "signed-out" | "same-plan" | "needs-approval"
  | "missing-capability" | "unknown-model" | "probe-timed-out" | "switch-refused" | "conversation-changed";
export interface SkippedBackup { selection: ModelSelection; why: BackupSkip; detail?: string }

export type TakeoverEngine = SelectableInstance & { displayName?: string; capabilities: ProviderAdapter["capabilities"] };
export function quotaBot<T extends { modelSelection: ModelSelection }>(bot: T, dispatched: ModelSelection | undefined) {
  return dispatched && dispatched !== bot.modelSelection ? { ...bot, modelSelection: dispatched } : bot;
}

type Bot = { id: string; name: string };
/** A bot as one of its threads sees it: its approval level decides which AI it may move to by itself. */
type ThreadBot = Bot & Parameters<typeof approvalModeFor>[0];

export interface LimitTakeoverDeps {
  file: string;
  /** Where model holds and sign-outs are kept across restarts. */
  holdsFile?: string;
  /** Every engine here as last read: no probe, so a turn never waits on one. */
  engines(): TakeoverEngine[];
  configs(): InstanceConfigMap;
  context: DefaultSelectionContext;
  /** Until when this engine refuses work, or null. */
  blockedUntil(instanceId: string, model?: string): number | null;
  /** What holds this engine for a model now: the account ("engine"), only some of its models ("model", OpenCode's Go
   * subscription's meter), or null. Asked whenever `blockedUntil` holds one, to decide who may carry on. */
  holdScope?(instanceId: string, model?: string): "engine" | "model" | null;
  /** When this engine's limit resets, when that is known. */
  resetAt?(instanceId: string, model?: string): number | null;
  /** When `model`'s own separately metered allowance resets from usage readings (e.g. Antigravity model groups) when a refusal omits `limitResetsAt`. */
  allowanceResetAt?(instanceId: string, model?: string): number | null;
  /** Only the usage meter holds this engine, with no refusal of its own. */
  meterOnly?(instanceId: string, model?: string): boolean;
  /** The backups the person chose for this bot, or for every bot. */
  chosen(botId: string): ModelSelection[];
  /** The backups a signed-out AI's turns go to, as for a turn its AI never started: the bot's own list, or the
   * installation's one backup while Automatic recovery is on. `chosen` when not given. */
  signedOutChosen?(botId: string): ModelSelection[];
  /** The bot's effective requirements (This computer, tool switches, selection and approval) for capability checks. */
  recoveryUse?(botId: string, approval?: ApprovalMode): RecoveryUse | undefined;
  engineName(instanceId: string): string;
  tell(bot: Bot, text: string): void;
  /** A conversation moved off a limited or signed-out AI: it goes back once that ends. */
  record(failover: LimitFailover): void;
  /** One model's own hold ended before the wait it named, because a turn on it worked: the conversations moved off that
   * model go back at their next turn rather than wait that out. */
  released?(instanceId: string, model: string, until: number): void;
  /** OMB_QUOTA_SWITCH: off, nothing carries on by itself. */
  enabled?(): boolean;
  /** Where the AIs run, for the sign-out notice: "on the Cloud", "on this computer". */
  where?: string;
  /** A Cloud: its sign-out notice says the AI isn't signed in there yet. */
  cloud?: boolean;
  /** A Team Cloud's own name, which its sign-out notice says instead of My Cloud. */
  team?: string;
  /** The AI's status, as last read, says it is signed out. */
  signedOutNow?(instanceId: string): boolean;
  /** A sign-out was first noticed: what the app shows of that AI's sign-in is read again. */
  signedOutNoticed?(instanceId: string): void;
  /** The bots that run on this AI, for the sign-out notice's list of those with nothing to carry on for them. */
  botsOn?(instanceId: string): Array<ThreadBot & { modelSelection: ModelSelection }>;
  log?(line: string): void;
  now?(): number;
}

interface SavedHolds { models?: Record<string, HeldModel>; signedOut?: Record<string, number>; refusals?: Record<string, string> }

/** A turn its AI stopped for want of a sign-in. ACP engines stop an account out of credit or with no active plan as
 * "auth_required" too; signing in again fixes neither, so those words are no sign-out. */
export function signedOutStop(stopReason: string | null | undefined, said: string | undefined): boolean {
  return stopReason === "auth_required" && !(said && (engineFailureKind(said) === "credits" || classifyError({ text: said }).reason === "quota"));
}
/** A row a conversation shows when its turn carried on elsewhere: `setup` marks the one signing in fixes. */
export interface CarriedOnRow extends ServerToolText { name: string; ok: boolean; setup?: boolean }

export function createLimitTakeover(deps: LimitTakeoverDeps) {
  const now = deps.now ?? Date.now;
  const notices = new LimitNotices(deps.file, now);
  const heldModels = new Map<string, HeldModel>();
  /** Each signed-out AI and when it last refused a turn for that. */
  const signedOut = new Map<string, number>();
  /** Of those, each that is signed in and refused the account, with the refusal's words: signing in again does not fix it. */
  const refusals = new Map<string, string>();
  /** Each thread's last setup error, until that turn ends. */
  const setupSaid = new Map<string, Extract<RuntimeEvent, { type: "runtime.error" }>>();
  const modelKey = (selection: ModelSelection) => `${selection.instanceId}\u0000${selection.model}`;
  /** The AI and model one of those ids names. */
  const selectionOfKey = (key: string): ModelSelection => {
    const at = key.indexOf("\u0000");
    return { instanceId: key.slice(0, at), model: key.slice(at + 1) };
  };
  const signedOutKey = (instanceId: string) => `signed-out\u0000${instanceId}`;
  const incidentKey = (botId: string) => `incident\u0000${botId}`;
  /** The notice and incident key of what refused: the account on an engine, a sign-in, or one model. */
  const limitedKey = (from: ModelSelection, scope: TakeoverScope) => scope === "engine" ? from.instanceId
    : scope === "signed-out" ? signedOutKey(from.instanceId) : modelKey(from);

  /** What a restart left held: an id that ran out is kept while another id of its refusal is still held. */
  const load = (file: string): void => {
    let saved: SavedHolds;
    try { saved = JSON.parse(readFileSync(file, "utf8")) as SavedHolds; } catch { return; }
    for (const [key, hold] of Object.entries(saved?.models ?? {})) {
      // A file written before holds named their refusal frees each id on its own, as that build did.
      if (Number.isFinite(hold?.until) && (hold.scope === "model" || hold.scope === "credits")) {
        heldModels.set(key, { ...hold, refusal: typeof hold.refusal === "string" ? hold.refusal : randomUUID() });
      }
    }
    for (const [instanceId, at] of Object.entries(saved?.signedOut ?? {})) {
      if (Number.isFinite(at) && at > now() - SIGNED_OUT_STRETCH_MS) signedOut.set(instanceId, at);
    }
    for (const [instanceId, words] of Object.entries(saved?.refusals ?? {})) {
      if (signedOut.has(instanceId) && typeof words === "string") refusals.set(instanceId, words);
    }
    prune();
  };

  /** Drops a hold that ran out, unless another id of its refusal is still held: a turn that works on the id that ran
   * out still knows the refusal that frees its siblings. */
  const prune = (): boolean => {
    const live = new Set<string>();
    for (const hold of heldModels.values()) if (hold.until > now()) live.add(hold.refusal);
    let dropped = false;
    for (const [id, hold] of heldModels) {
      if (hold.until > now() || live.has(hold.refusal)) continue;
      heldModels.delete(id);
      dropped = true;
    }
    return dropped;
  };

  const save = (): void => {
    prune();
    if (!deps.holdsFile) return;
    const holds: SavedHolds = { models: Object.fromEntries(heldModels), signedOut: Object.fromEntries(signedOut), refusals: Object.fromEntries(refusals) };
    try {
      writeFileAtomic(deps.holdsFile, JSON.stringify(holds), { mode: 0o600 });
    } catch (error) {
      console.error(`limit takeover: could not save holds: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (deps.holdsFile) load(deps.holdsFile);

  /** The hold kept for this model; one that has run out no longer holds it. */
  const heldEntry = (selection: ModelSelection): HeldModel | null => {
    const held = heldModels.get(modelKey(selection));
    if (!held || held.until > now()) return held ?? null;
    if (prune()) save();
    return null;
  };

  const modelHeld = (selection: ModelSelection): ModelHold | null => {
    const held = heldEntry(selection);
    return held && { until: held.until, ...(held.resetsAt !== undefined ? { resetsAt: held.resetsAt } : {}), scope: held.scope };
  };

  /** One refusal holds every id of one allowance, with one deadline and one refusal id, so a turn that works on any of
   * them frees them together and frees no other model's hold. */
  const holdModels = (selections: readonly ModelSelection[], scope: "model" | "credits", resetsAt?: number): void => {
    const at = now(), named = resetsAt !== undefined && resetsAt > at ? resetsAt : undefined;
    // A group whose ids all ran out is over: only a group a sibling still holds keeps its refusal, so this refusal is a
    // new stretch and no id of the old one frees it.
    prune();
    const before = selections.map((selection) => {
      const kept = heldModels.get(modelKey(selection));
      return { selection, held: kept && kept.until > at ? kept : undefined, refusal: kept?.refusal };
    });
    // A later refusal of an id this stretch held keeps that id's refusal, so the ids it held still free together.
    const refusal = before.find((one) => one.refusal !== undefined)?.refusal ?? randomUUID();
    for (const { selection, held } of before) {
      // A refusal that names no reset never shortens one an earlier refusal named: only a guessed hold replaces a guess. It
      // does hold the model again from now, since this refusal says the model is still limited.
      if (!named && held?.resetsAt !== undefined) {
        heldModels.set(modelKey(selection), { until: Math.max(held.until, Math.min(held.resetsAt, at + UNNAMED_LIMIT_MS)), resetsAt: held.resetsAt, scope, refusal });
        continue;
      }
      heldModels.set(modelKey(selection), { until: Math.min(named ?? at + UNNAMED_LIMIT_MS, at + MODEL_HOLD_MS), ...(named ? { resetsAt: named } : {}), scope, refusal });
    }
    save();
  };

  const holdModel = (selection: ModelSelection, scope: "model" | "credits", resetsAt?: number): void => holdModels([selection], scope, resetsAt);

  /** A new turn on this AI goes to another one: it refused a sign-in within the re-check interval, or its status says
   * it is still signed out. */
  const signedOutHeld = (instanceId: string): boolean => {
    const at = signedOut.get(instanceId);
    return at !== undefined && (now() - at < SIGNED_OUT_RECHECK_MS || deps.signedOutNow?.(instanceId) === true);
  };

  const noteSignedOut = (instanceId: string, refusal?: string): void => {
    const first = !signedOut.has(instanceId);
    signedOut.set(instanceId, now());
    if (refusal) refusals.set(instanceId, redactSecretsInText(refusal));
    // The account was refused and now the AI is signed out: that is news, not the same stretch.
    else if (refusals.delete(instanceId)) notices.endedEverywhere(signedOutKey(instanceId));
    save();
    if (first) deps.signedOutNoticed?.(instanceId);
  };

  /** The AI is signed in again, or a turn on it worked: every bot's next turn may use it, and its next sign-out is told. */
  const signedIn = (instanceId: string, checkedSince?: number): boolean => {
    const heldAt = signedOut.get(instanceId);
    if (checkedSince !== undefined && heldAt !== undefined && heldAt >= checkedSince) return false;
    if (!signedOut.delete(instanceId)) return true;
    refusals.delete(instanceId);
    save();
    notices.endedEverywhere(signedOutKey(instanceId));
    return true;
  };

  const notReady = (engine: TakeoverEngine): string => engine.enabled === false ? "switched off"
    : engine.snapshot.state !== "available" ? engine.snapshot.reason ?? "unavailable"
    : deps.context.refusal?.(engine) ?? (statusSignedOut(engine) ? "signed out" : "not ready");

  const skipped = (engines: TakeoverEngine[], current: TakeoverEngine, selection: ModelSelection, scope: TakeoverScope, approval?: ApprovalMode, use?: RecoveryUse): Omit<SkippedBackup, "selection"> | null => {
    const engine = engines.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!engine) return { why: "not-configured" };
    if (!readyToRun(engine, deps.context)) return { why: "not-ready", detail: notReady(engine) };
    if (deps.blockedUntil(engine.instanceId, selection.model) !== null) return { why: "limited" };
    if (modelHeld(selection) !== null) return { why: "model-held" };
    if (engine.instanceId !== current.instanceId) {
      if (signedOutHeld(engine.instanceId)) return { why: "signed-out" };
      // Another sign-in to the same plan never carries a limit (that rotates accounts); it may stand in for one signed out.
      if (scope !== "signed-out" && !limitBackupAllowed(current, engine, deps.configs()[engine.instanceId], deps.configs()[current.instanceId])) return { why: "same-plan" };
      // The same rule as switching by hand: a level the other AI has no such mode for needs the person first.
      if (approval && modelSwitchNeedsAsk(approval, current.driverKind, engine.driverKind)) return { why: "needs-approval" };
    }
    const missing = recoveryCapabilityError(current, engine, use);
    if (missing) return { why: "missing-capability", detail: missing };
    return engine.models.default === selection.model || engine.models.options.some((model) => model.id === selection.model) ? null : { why: "unknown-model" };
  };

  /** The AIs that may carry on while `from` is limited or signed out, best first: the backups the person chose, in their
   * order, then for one model's limit or its credits the same AI's own default model, so the person's explicit picks are
   * never overridden. A bot with no backup chosen gets
   * none, and no other AI is picked for it: with none usable the bot waits for the reset or a sign-in. `approval`: the thread's
   * level, when known. `chosen`: the backups to weigh instead of the bot's and the installation's. `skipped`: each backup
   * left out, and why. */
  function weighBackups(botId: string, from: ModelSelection, scope: TakeoverScope = "engine", approval?: ApprovalMode, chosen?: readonly ModelSelection[], use?: RecoveryUse): { backups: ModelSelection[]; skipped: SkippedBackup[] } {
    const engines = deps.engines();
    const current = engines.find((engine) => engine.instanceId === from.instanceId);
    if (!current) return { backups: [], skipped: [] };
    const requirements = use ?? deps.recoveryUse?.(botId, approval) ?? (approval ? { approvalMode: approval } : undefined);
    const out: ModelSelection[] = [];
    const left: SkippedBackup[] = [];
    const add = (chosenPick: ModelSelection) => {
      const pick = withOfferedReasoning(chosenPick, engines.find((engine) => engine.instanceId === chosenPick.instanceId));
      if (pick.instanceId === from.instanceId && pick.model === from.model) return;
      if ([...out, ...left.map((one) => one.selection)].some((known) => known.instanceId === pick.instanceId && known.model === pick.model)) return;
      if (pick.instanceId === from.instanceId && (scope === "engine" || scope === "signed-out")) {
        left.push({ selection: pick, why: scope === "signed-out" ? "signed-out" : "limited" });
        return;
      }
      const why = skipped(engines, current, pick, scope, approval, requirements);
      if (why) left.push({ selection: pick, ...why });
      else out.push(pick);
    };
    const picked = chosen ?? deps.chosen(botId);
    for (const selection of chosen ?? (scope === "signed-out" ? deps.signedOutChosen?.(botId) ?? picked : picked)) add(selection);
    // The same AI's own default model may carry on for one model's limit or its credits, but only after the backups the person chose, in their order.
    if ((scope === "model" || scope === "credits") && picked.length) add({ instanceId: current.instanceId, model: current.models.default });
    return { backups: out, skipped: left };
  }

  function backups(botId: string, from: ModelSelection, scope: TakeoverScope = "engine", approval?: ApprovalMode, chosen?: readonly ModelSelection[], use?: RecoveryUse): ModelSelection[] {
    return weighBackups(botId, from, scope, approval, chosen, use).backups;
  }

  const passedOver = (bot: Bot, from: ModelSelection, scope: TakeoverScope, left: readonly SkippedBackup[]): void => {
    for (const { selection, why, detail } of left) {
      // A status reason or a refusal may carry an engine's address with its credential in it.
      (deps.log ?? console.warn)(redactSecretsInText(`limit takeover: ${bot.name} (${bot.id}) on ${from.instanceId}/${from.model} (${scope}) passed over backup ${selection.instanceId}/${selection.model}: ${why}${detail ? ` (${detail})` : ""}`));
    }
  };

  const label = (selection: ModelSelection, from: ModelSelection) => (selection.instanceId === from.instanceId
    ? `${deps.engineName(selection.instanceId)} ${selection.model}` : deps.engineName(selection.instanceId));
  /** What refused, as the person knows it: the AI, or for one model's own limit that AI's allowance or model. */
  const refusedName = (from: ModelSelection, scope: TakeoverScope) => {
    if (scope !== "model" && scope !== "credits") return deps.engineName(from.instanceId);
    const engine = deps.engines().find((candidate) => candidate.instanceId === from.instanceId);
    const allowance = engine?.driverKind === "antigravityAgent" ? antigravityAllowanceLabel(from.model) : undefined;
    return allowance ? `${deps.engineName(from.instanceId)} (${allowance})` : `${deps.engineName(from.instanceId)} ${from.model}`;
  };

  /** Once for this stretch of `from`'s limit or sign-out, and for a sign-out again every SIGNED_OUT_REPEAT_MS: which AI carries
   * on for `bot` meanwhile, or that it waits. The words told, or null when there is nothing to say now, or when they are
   * a refused account's own, which its failed turn shows already.
   * Security invariant: on a team it never names the other bots that wait, which its reader may not know of; the stopped
   * turn's own line says what a person there can do. */
  const tell = (bot: Bot, from: ModelSelection, facts: { resetsAt?: number; scope?: TakeoverScope; backup?: ModelSelection }): string | null => {
    const scope = facts.scope ?? "engine";
    const signOut = scope === "signed-out";
    if (signOut && deps.team && !facts.backup) return null;
    const first = notices.first(bot.id, limitedKey(from, scope), signOut ? now() + SIGNED_OUT_STRETCH_MS : facts.resetsAt);
    const scheduled = signOut && notices.due(EVERY_BOT, limitedKey(from, scope), SIGNED_OUT_REPEAT_MS);
    if (!first && !scheduled) return null;
    const refusal = signOut ? refusals.get(from.instanceId) : undefined;
    if (refusal) {
      deps.tell(bot, refusal);
      return null;
    }
    const backup = facts.backup ? { backup: label(facts.backup, from) } : {};
    const stuck = signOut && !facts.backup ? (deps.botsOn?.(from.instanceId) ?? []).filter((one) => backups(one.id, one.modelSelection, "signed-out", approvalModeFor(one)).length === 0).map((one) => one.name) : [];
    const text = signOut ? signedOutNoticeText({ engine: refusedName(from, scope), bot: bot.name, where: deps.where ?? "on this computer", cloud: deps.cloud === true, ...(deps.team ? { team: deps.team } : {}), ...backup, ...(stuck.length ? { stuck } : {}) })
      : limitNoticeText({ engine: refusedName(from, scope), bot: bot.name, ...(facts.resetsAt ? { resetsAt: facts.resetsAt } : {}), ...(scope === "credits" ? { credits: true } : {}), ...backup });
    deps.tell(bot, text);
    return text;
  };

  /** A conversation of `botId` moved from `from` to `to` because `from` was limited or signed out; it goes back once
   * that ends. */
  const moved = (botId: string, threadId: string, from: ModelSelection, to: ModelSelection, resetsAt?: number, scope?: TakeoverScope, restoreTo = from): void => {
    const held = restoreTo.instanceId === from.instanceId && restoreTo.model === from.model ? undefined : from;
    deps.record({ botId, threadId, from: restoreTo, ...(held ? { held } : {}), to, resetsAt: resetsAt ?? null, at: now(), ...(scope === "signed-out" ? { why: "signed-out" as const } : {}),
      ...(scope === "engine" && deps.meterOnly?.(from.instanceId, from.model) ? { meter: true as const } : {}) });
  };

  /** A turn on `selection` worked for this bot: its engine's next limit is a new stretch, and it is plainly signed in. */
  const worked = (botId: string, selection: ModelSelection): void => {
    const key = modelKey(selection);
    const freed = heldModels.get(key);
    // One refusal holds every id of one allowance, so the turn that works frees the ids that refusal wrote: another
    // model's own hold stays, even one that names the same reset.
    const released = new Set([key]);
    if (freed) for (const [held, hold] of heldModels) if (hold.refusal === freed.refusal) released.add(held);
    // The wait each freed id named, so a conversation moved off it goes back at its next turn instead of waiting it out.
    const waits = new Set<{ id: string; wait: number }>();
    let ended = false;
    for (const id of released) {
      const hold = heldModels.get(id);
      if (!hold) continue;
      waits.add({ id, wait: hold.resetsAt ?? hold.until });
      heldModels.delete(id);
      ended = true;
    }
    if (ended) save();
    for (const { id, wait } of waits) {
      const freed = selectionOfKey(id);
      deps.released?.(freed.instanceId, freed.model, wait);
    }
    // The notice and incident marks of every id freed, so a refusal of one of them later is a new stretch, told again.
    for (const who of [botId, incidentKey(botId)]) {
      notices.ended(who, selection.instanceId);
      for (const id of released) notices.ended(who, id);
    }
    signedIn(selection.instanceId);
  };

  function holdOn(selection: ModelSelection): { scope: TakeoverScope; resetsAt?: number } | null {
    const engineUntil = deps.blockedUntil(selection.instanceId, selection.model);
    const model = engineUntil === null ? modelHeld(selection) : null;
    const scope: TakeoverScope | null = engineUntil !== null ? deps.holdScope?.(selection.instanceId, selection.model) ?? "engine"
      : model ? model.scope : signedOutHeld(selection.instanceId) ? "signed-out" : null;
    if (!scope) return null;
    const resetsAt = scope === "signed-out" ? undefined
      : scope === "engine" || !model ? deps.resetAt?.(selection.instanceId, selection.model) ?? undefined
      : model.resetsAt;
    return { scope, ...(resetsAt && resetsAt > now() ? { resetsAt } : {}) };
  }

  const heldGroupModels = (selection: ModelSelection): string[] | undefined => {
    const held = heldEntry(selection);
    if (!held) return undefined;
    const models: string[] = [];
    for (const [id, entry] of heldModels) {
      if (entry.refusal !== held.refusal) continue;
      const member = selectionOfKey(id);
      if (member.instanceId === selection.instanceId) models.push(member.model);
    }
    return models.length > 1 ? models : undefined;
  };

  function refusalCheck(history: readonly BackupRefusal[]) {
    const engines = deps.engines(), configs = deps.configs();
    const resolvedConfigs: InstanceConfigMap = { ...configs };
    let policy: ReturnType<typeof recoveryPolicy> | undefined;
    for (const refusal of history) {
      const live = engines.find((engine) => engine.instanceId === refusal.selection.instanceId);
      const source = live ?? (refusal.driverKind || refusal.scope === "signed-out"
        ? { instanceId: refusal.selection.instanceId, driverKind: refusal.driverKind ?? "" }
        : undefined);
      if (!source) return () => ({ scope: "engine" as const });
      if (!live && refusal.payPerUse && !resolvedConfigs[source.instanceId]) {
        resolvedConfigs[source.instanceId] = { access: "api" } as InstanceConfigMap[string];
      }
      policy = recoveryPolicy(policy?.limits, source, refusal.scope, resolvedConfigs);
    }
    return (selection: ModelSelection) => {
      const exact = history.find((r) => modelKey(r.selection) === modelKey(selection)
        || (r.selection.instanceId === selection.instanceId && r.models?.includes(selection.model)));
      if (exact) return { scope: exact.scope };
      if (policy?.allows(engines.find((engine) => engine.instanceId === selection.instanceId) ?? null)) return null;
      const signedOut = history.some((r) => r.scope === "signed-out" && r.selection.instanceId === selection.instanceId);
      return { scope: signedOut ? "signed-out" as const : "engine" as const };
    };
  }

  function refusalFor(selection: ModelSelection, history?: readonly BackupRefusal[]): { scope: TakeoverScope; resetsAt?: number } | null {
    if (history?.length) return refusalCheck(history)(selection);
    return null;
  }

  function afterRefusals(candidates: ModelSelection[], history?: readonly BackupRefusal[]) {
    if (!history?.length) return candidates;
    const refused = refusalCheck(history);
    return candidates.filter((pick) => !refused(pick));
  }

  function heldAtStart(bot: ThreadBot, selection: ModelSelection, recovering = false, chosen?: readonly ModelSelection[], use?: RecoveryUse): { scope: TakeoverScope; resetsAt?: number } | null {
    const held = holdOn(selection);
    if (!held) return null;
    const carries = (deps.enabled?.() ?? true) && backups(bot.id, selection, held.scope, approvalModeFor(bot), chosen, use).length > 0;
    return carries || (recovering && held.scope !== "signed-out") ? held : null;
  }

  function carryOnRows(bot: Bot, from: ModelSelection, to: ModelSelection, facts: { scope: TakeoverScope; resetsAt?: number }): CarriedOnRow[] {
    const told = tell(bot, from, { ...facts, backup: to });
    if (facts.scope === "signed-out" && refusals.has(from.instanceId)) {
      const row = noticeTool("chat.notice.backupAccountRefused", { from: refusedName(from, facts.scope), to: label(to, from) }, { ok: true });
      return [{ ...row, name: `recovery: ${row.name}` }];
    }
    const line = facts.scope === "signed-out" ? signedOutLine(refusedName(from, facts.scope), label(to, from))
      : failoverLine(refusedName(from, facts.scope), label(to, from), facts.resetsAt);
    return [{ name: `recovery: ${line}`, ok: true, ...(facts.scope === "signed-out" ? { nameCode: "chat.notice.failoverSignedOut", nameParams: { from: refusedName(from, facts.scope), to: label(to, from) } } : {}) }, ...(told && facts.scope === "signed-out" ? [{ name: `notice: ${told}`, ok: true, setup: true }] : [])];
  }

  return {
    backups,
    weighBackups,
    passedOver,
    /** This model alone, held by its own limit; null when it is not. */
    modelHeld,
    /** This model's own limit refused a turn: it is held until the reset the limit named, an hour when it named none,
     * and at most MODEL_HOLD_MS. A later refusal that names no reset keeps that reset and holds it an hour more from then. */
    holdModel,
    /** The AI refused a turn because it is signed out. */
    noteSignedOut,
    signedIn,
    /** Whether a conversation moved off this signed-out AI waits before going back: until it is signed in again or a
     * turn on it works. */
    stillSignedOut: (instanceId: string): boolean => signedOut.has(instanceId),
    /** Before a turn on `selection`: what holds that AI, when another AI can take the turn instead, so it starts there
     * with no refused turn first. Null when nothing holds it, or when nothing could carry on and the AI is tried as
     * usual. `recovering`: Automatic recovery has backups of its own for a limit. */
    heldAtStart,
    refusalFor,
    afterRefusals,
    routineBackupTarget(bot: ThreadBot & { modelSelection: ModelSelection }, scope: TakeoverScope, options: { ownSubscription: boolean; startupRecovery: boolean }, history?: readonly BackupRefusal[], limitModels?: readonly string[]) {
      if (scope !== "signed-out" && options.ownSubscription) return null;
      const held = scope === "signed-out" ? { scope } as const : holdOn(bot.modelSelection);
      if (!held || (scope !== "signed-out" && held.scope === "signed-out")) return null;
      if (!(deps.enabled?.() ?? true)) return options.startupRecovery;
      const source = deps.engines().find((engine) => engine.instanceId === bot.modelSelection.instanceId);
      const payPerUse = billsEachUse(deps.configs()[bot.modelSelection.instanceId]) ? true as const : undefined;
      const models = held.scope === "model" || held.scope === "credits"
        ? [...new Set([...(limitModels ?? []), ...(heldGroupModels(bot.modelSelection) ?? [])])]
        : [];
      const currentRefusal: BackupRefusal = {
        selection: bot.modelSelection, scope: held.scope,
        ...(source ? { driverKind: source.driverKind } : {}),
        ...(payPerUse ? { payPerUse } : {}),
        ...(models.length ? { models } : {}),
      };
      const next = afterRefusals(backups(bot.id, bot.modelSelection, held.scope, approvalModeFor(bot)), [...(history ?? []), currentRefusal])[0];
      return next ? {
        failed: bot.modelSelection, scope: held.scope, target: next,
        ...(source ? { driverKind: source.driverKind } : {}),
        ...(payPerUse ? { payPerUse } : {}),
        ...(models.length ? { models } : {}),
      } : null;
    },
    routineBackup(bot: ThreadBot & { modelSelection: ModelSelection }, scope: TakeoverScope, options: { ownSubscription: boolean; startupRecovery: boolean }): boolean {
      if (scope === "signed-out") return (deps.enabled?.() ?? true)
        ? backups(bot.id, bot.modelSelection, scope, approvalModeFor(bot)).length > 0
        : options.startupRecovery;
      if (options.ownSubscription) return false;
      const held = heldAtStart(bot, bot.modelSelection, !(deps.enabled?.() ?? true) && options.startupRecovery);
      return held !== null && held.scope !== "signed-out";
    },
    /** Every runtime event of a bot's thread, with the model its turn ran on: a model's own limit holds that model, a
     * refused sign-in holds the AI, and a turn that works ends what held it. */
    noteRuntimeEvent(botId: string, selection: ModelSelection | undefined, event: RuntimeEvent): void {
      if (event.type === "runtime.error" && event.setup) setupSaid.set(event.threadId, event);
      const said = event.type === "turn.completed" || event.type === "session.exited" ? setupSaid.get(event.threadId) : undefined;
      if (said !== undefined) setupSaid.delete(event.threadId);
      if (!selection) return;
      if (event.type === "runtime.error" && (event.limit === "model" || event.limit === "credits")) {
        const held = event.limitModels?.length ? event.limitModels : [selection.model];
        const resetsAt = event.limitResetsAt ?? deps.allowanceResetAt?.(selection.instanceId, selection.model) ?? undefined;
        holdModels(held.map((model) => ({ ...selection, model })), event.limit, resetsAt);
      }
      // ACP answers a stopped prompt as a completed turn, so only a turn that was not stopped says the model works.
      else if (event.type === "turn.completed" && event.ok && event.stopReason !== "cancelled") worked(botId, selection);
      else if (event.type === "turn.completed" && signedOutStop(event.stopReason, said?.message)) noteSignedOut(selection.instanceId, said?.accountRefused ? (said.shared ?? said).message : undefined);
    },
    tell,
    moved,
    /** A turn refused at its start (a limit, or a sign-out) runs on `to` now: the conversation goes back once that ends,
     * the person hears it once, and these are the rows its conversation shows: one line, and for a sign-out told here,
     * the notice whose Sign in fixes it. */
    carriedOn(bot: Bot, threadId: string, from: ModelSelection, to: ModelSelection, facts: { scope: TakeoverScope; resetsAt?: number; restoreTo?: ModelSelection }): CarriedOnRow[] {
      moved(bot.id, threadId, from, to, facts.resetsAt, facts.scope, facts.restoreTo);
      return carryOnRows(bot, from, to, facts);
    },
    /** Before a turn on `selection`: when what holds that AI is already known and one of `chosen` can take the turn, that
     * backup and what held it; the backups passed over are logged. Null when the turn goes to `selection` as usual. */
    takeoverAtStart(bot: ThreadBot, selection: ModelSelection, chosen: readonly ModelSelection[],
      refusals: readonly BackupRefusal[] = [], use?: RecoveryUse): { to: ModelSelection; scope: TakeoverScope; resetsAt?: number } | null {
      const primary = refusals.find((r) => modelKey(r.selection) === modelKey(selection));
      const held = holdOn(selection) ?? (refusals.length ? { scope: primary?.scope ?? "engine" as const } : null);
      if (!held || !(deps.enabled?.() ?? true)) return null;
      const { backups: usable, skipped } = weighBackups(bot.id, selection, held.scope, approvalModeFor(bot), chosen, use);
      passedOver(bot, selection, held.scope, skipped);
      const to = afterRefusals(usable, refusals)[0];
      return to ? { to, ...held } : null;
    },
    /** A turn of a room that runs on `to` while `from` is held: the person hears it once, and these are the rows the room
     * shows. Nothing is recorded to go back, since the member's own AI is tried again on its next turn. */
    carryOnRows,
    /** True once per bot for each stretch of this limit or sign-out: the one incident its Chief is told about, not one per
     * refused turn. */
    firstIncident(botId: string, from: ModelSelection, scope: TakeoverScope = "engine", resetsAt?: number): boolean {
      return notices.first(incidentKey(botId), limitedKey(from, scope), scope === "signed-out" ? now() + SIGNED_OUT_STRETCH_MS : resetsAt);
    },
    worked,
  };
}

export type LimitTakeover = ReturnType<typeof createLimitTakeover>;
