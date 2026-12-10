import { type ServerToolText } from "../../shared/server-text.ts";
// When the AI a bot runs on reaches its usage limit, or is signed out, the bot carries on with a backup the person chose
// until that limit resets or the AI is signed in again, without anyone being asked, and the person hears it once
// for that stretch. What is held (an engine's limit on the reset clock, one model's own limit, a sign-in that expired)
// is saved, so every new turn and thread of every bot starts on the AI that carries on, a restart included.
import { readFileSync } from "node:fs";

import { approvalModeFor, modelSwitchNeedsAsk, type ApprovalMode } from "../../shared/approval-mode.ts";
import { writeFileAtomic } from "../atomic.ts";
import { recoveryCapabilityError, withOfferedReasoning } from "../automatic-recovery.ts";
import {
  selectionKey,
  type InstanceConfigMap,
  type ProviderAdapter,
  type RuntimeEvent,
  type SelectionKey,
} from "../contracts.ts";
import { readyToRun, signedOut as statusSignedOut, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { engineFailureKind } from "../drivers/engine-errors.ts";
import { classifyError } from "../drivers/retry.ts";
import { failoverLine, limitBackupAllowed, SAME_MODEL_POOL_DRIVERS, signedOutLine, type LimitFailover } from "../limit-failover.ts";
import { LimitNotices, limitNoticeText, signedOutNoticeText } from "../limit-notices.ts";
import { UNNAMED_LIMIT_MS } from "../limit-resets.ts";
import { redactSecretsInText } from "../redact.ts";
import type { ModelSelection } from "../../shared/wire.ts";

/** What a usage limit refused (the runtime error's `limit`): the account on that engine, one model's own window, or
 * one model's extra usage credits. */
export type LimitScope = "engine" | "model" | "credits";
/** Why another AI carries on: one of those limits, or the AI's sign-in expired. */
export type TakeoverScope = LimitScope | "signed-out";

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

export type BackupSkip = "not-configured" | "not-ready" | "limited" | "model-held" | "signed-out" | "same-plan" | "needs-approval"
  | "missing-capability" | "unknown-model" | "probe-timed-out" | "switch-refused" | "conversation-changed" | "already-tried";
export interface SkippedBackup { selection: ModelSelection; why: BackupSkip; detail?: string }

export interface WeighBackupsOptions {
  readonly approval?: ApprovalMode;
  readonly chosen?: readonly ModelSelection[];
  readonly excludeKeys?: ReadonlySet<SelectionKey>;
  readonly autoDiscoverSameModelPool?: boolean;
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export type TakeoverEngine = SelectableInstance & { displayName?: string; capabilities: ProviderAdapter["capabilities"] };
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
  /** Only the usage meter holds this engine, with no refusal of its own. */
  meterOnly?(instanceId: string, model?: string): boolean;
  /** The backups the person chose for this bot, or for every bot. */
  chosen(botId: string): ModelSelection[];
  /** The backups a signed-out AI's turns go to, as for a turn its AI never started: the bot's own list, or the
   * installation's one backup while Automatic recovery is on. `chosen` when not given. */
  signedOutChosen?(botId: string): ModelSelection[];
  /** Global fallback backup (Tier-3), kept behind Tier-0/1/2 even when included in `chosen`. */
  globalBackup?(): ModelSelection | undefined;
  engineName(instanceId: string): string;
  tell(bot: Bot, text: string): void;
  /** A conversation moved off a limited or signed-out AI: it goes back once that ends. */
  record(failover: LimitFailover): void;
  /** OMB_QUOTA_SWITCH: off, nothing carries on by itself. */
  enabled?(): boolean;
  /** Where the AIs run, for the sign-out notice: "on the Cloud", "on this computer". */
  where?: string;
  /** The AI's status, as last read, says it is signed out. */
  signedOutNow?(instanceId: string): boolean;
  /** A sign-out was first noticed: what the app shows of that AI's sign-in is read again. */
  signedOutNoticed?(instanceId: string): void;
  /** The bots that run on this AI, for the sign-out notice's list of those with nothing to carry on for them. */
  botsOn?(instanceId: string): Array<ThreadBot & { modelSelection: ModelSelection }>;
  log?(line: string): void;
  now?(): number;
}

interface SavedHolds { models?: Record<string, ModelHold>; signedOut?: Record<string, number> }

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
  const heldModels = new Map<string, ModelHold>();
  /** Each signed-out AI and when it last refused a turn for that. */
  const signedOut = new Map<string, number>();
  /** What each thread's turn said in its last setup error, until that turn ends. */
  const setupSaid = new Map<string, string>();
  const modelKey = (selection: ModelSelection) => `${selection.instanceId}\u0000${selection.model}`;
  const signedOutKey = (instanceId: string) => `signed-out\u0000${instanceId}`;
  const incidentKey = (botId: string) => `incident\u0000${botId}`;
  /** The notice and incident key of what refused: the account on an engine, a sign-in, or one model. */
  const limitedKey = (from: ModelSelection, scope: TakeoverScope) => scope === "engine" ? from.instanceId
    : scope === "signed-out" ? signedOutKey(from.instanceId) : modelKey(from);

  /** What a restart left held, without what has run out. */
  const load = (file: string): void => {
    let saved: SavedHolds;
    try { saved = JSON.parse(readFileSync(file, "utf8")) as SavedHolds; } catch { return; }
    for (const [key, hold] of Object.entries(saved?.models ?? {})) {
      if (Number.isFinite(hold?.until) && hold.until > now() && (hold.scope === "model" || hold.scope === "credits")) heldModels.set(key, hold);
    }
    for (const [instanceId, at] of Object.entries(saved?.signedOut ?? {})) {
      if (Number.isFinite(at) && at > now() - SIGNED_OUT_STRETCH_MS) signedOut.set(instanceId, at);
    }
  };
  if (deps.holdsFile) load(deps.holdsFile);

  const save = (): void => {
    if (!deps.holdsFile) return;
    const holds: SavedHolds = { models: Object.fromEntries(heldModels), signedOut: Object.fromEntries(signedOut) };
    try {
      writeFileAtomic(deps.holdsFile, JSON.stringify(holds), { mode: 0o600 });
    } catch (error) {
      console.error(`limit takeover: could not save holds: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const modelHeld = (selection: ModelSelection): ModelHold | null => {
    const held = heldModels.get(modelKey(selection));
    if (!held) return null;
    if (held.until > now()) return held;
    heldModels.delete(modelKey(selection));
    save();
    return null;
  };

  const holdModel = (selection: ModelSelection, scope: "model" | "credits", resetsAt?: number, ttlMs?: number): void => {
    const at = now(), named = resetsAt !== undefined && resetsAt > at ? resetsAt : undefined;
    const until = ttlMs !== undefined && ttlMs > 0
      ? at + ttlMs
      : Math.min(named ?? at + UNNAMED_LIMIT_MS, at + MODEL_HOLD_MS);
    heldModels.set(modelKey(selection), { until, ...(named ? { resetsAt: named } : {}), scope });
    save();
  };

  /** A new turn on this AI goes to another one: it refused a sign-in within the re-check interval, or its status says
   * it is still signed out. */
  const signedOutHeld = (instanceId: string): boolean => {
    const at = signedOut.get(instanceId);
    return at !== undefined && (now() - at < SIGNED_OUT_RECHECK_MS || deps.signedOutNow?.(instanceId) === true);
  };

  const noteSignedOut = (instanceId: string): void => {
    const first = !signedOut.has(instanceId);
    signedOut.set(instanceId, now());
    save();
    if (first) deps.signedOutNoticed?.(instanceId);
  };

  /** The AI is signed in again, or a turn on it worked: every bot's next turn may use it, and its next sign-out is told. */
  const signedIn = (instanceId: string): void => {
    if (!signedOut.delete(instanceId)) return;
    save();
    notices.endedEverywhere(signedOutKey(instanceId));
  };

  const notReady = (engine: TakeoverEngine): string => engine.enabled === false ? "switched off"
    : engine.snapshot.state !== "available" ? engine.snapshot.reason ?? "unavailable"
    : deps.context.refusal?.(engine) ?? (statusSignedOut(engine) ? "signed out" : "not ready");

  const skipped = (engines: TakeoverEngine[], current: TakeoverEngine, selection: ModelSelection, scope: TakeoverScope, approval?: ApprovalMode): Omit<SkippedBackup, "selection"> | null => {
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
    const missing = recoveryCapabilityError(current, engine);
    if (missing) return { why: "missing-capability", detail: missing };
    return engine.models.default === selection.model || engine.models.options.some((model) => model.id === selection.model) ? null : { why: "unknown-model" };
  };

  /** The AIs that may carry on while `from` is limited or signed out, best first: the backups the person chose, in their
   * order, then for one model's limit or its credits the same AI's own default model, so the person's explicit picks are
   * never overridden. A bot with no backup chosen gets
   * none, and no other AI is picked for it: with none usable the bot waits for the reset or a sign-in. `approval`: the thread's
   * level, when known. `chosen`: the backups to weigh instead of the bot's and the installation's. `skipped`: each backup
   * left out, and why. */
  function weighBackups(
    botId: string,
    from: ModelSelection,
    scope: TakeoverScope = "engine",
    approval?: ApprovalMode,
    chosen?: readonly ModelSelection[],
    opts?: WeighBackupsOptions,
  ): { backups: ModelSelection[]; skipped: SkippedBackup[] } {
    const engines = deps.engines();
    const current = engines.find((engine) => engine.instanceId === from.instanceId);
    if (!current) return { backups: [], skipped: [] };
    const effectiveApproval = opts?.approval ?? approval;
    const effectiveChosen = opts?.chosen ?? chosen;
    const excludeKeys = opts?.excludeKeys;
    const autoDiscover = opts?.autoDiscoverSameModelPool !== false;
    const out: ModelSelection[] = [];
    const left: SkippedBackup[] = [];
    const seen = new Set<SelectionKey>();
    const add = (chosenPick: ModelSelection) => {
      const pick = withOfferedReasoning(chosenPick, engines.find((engine) => engine.instanceId === chosenPick.instanceId));
      if (pick.instanceId === from.instanceId && pick.model === from.model && pick.variant === from.variant) return;
      const key = selectionKey(pick);
      if (seen.has(key)) return;
      seen.add(key);
      if (excludeKeys?.has(key)) {
        left.push({ selection: pick, why: "already-tried" });
        return;
      }
      if (pick.instanceId === from.instanceId && (scope === "engine" || scope === "signed-out")) {
        left.push({ selection: pick, why: scope === "signed-out" ? "signed-out" : "limited" });
        return;
      }
      const why = skipped(engines, current, pick, scope, effectiveApproval);
      if (why) left.push({ selection: pick, ...why });
      else out.push(pick);
    };
    const picked = effectiveChosen ?? (scope === "signed-out" ? deps.signedOutChosen?.(botId) ?? deps.chosen(botId) : deps.chosen(botId));
    const globalBackup = deps.globalBackup?.();
    const globalKey = globalBackup ? selectionKey(globalBackup) : undefined;
    const isPoolDriver = SAME_MODEL_POOL_DRIVERS.has(current.driverKind);
    const sameDriver = (entry: ModelSelection) =>
      engines.find((engine) => engine.instanceId === entry.instanceId)?.driverKind === current.driverKind;

    // Tier-0: explicit same-driver, same-model, same-variant entries on other instances (for pool drivers),
    // excluding the global recovery backup which belongs in Tier-3.
    if (isPoolDriver) {
      for (const entry of picked) {
        if (globalKey && selectionKey(entry) === globalKey) continue;
        if (entry.instanceId !== current.instanceId && entry.model === from.model && entry.variant === from.variant && sameDriver(entry)) {
          add(entry);
        }
      }
    }

    // Tier-1: auto-discovered same-driver, same-model, same-variant pool ordered deterministically per botId,
    // also excluding the global recovery backup so it never preempts Tier-1 and stays in Tier-3.
    if (autoDiscover && isPoolDriver) {
      const pool = engines
        .filter((engine) => engine.driverKind === current.driverKind && engine.instanceId !== current.instanceId)
        .sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
      if (pool.length > 0) {
        const offset = fnv1a(botId) % pool.length;
        const shifted = [...pool.slice(offset), ...pool.slice(0, offset)];
        for (const engine of shifted) {
          const candidate: ModelSelection = { instanceId: engine.instanceId, model: from.model, ...(from.variant !== undefined ? { variant: from.variant } : {}) };
          if (globalKey && selectionKey(candidate) === globalKey) continue;
          add(candidate);
        }
      }
    }

    // Tier-2: remaining explicit backups (excluding global recovery backup which belongs in Tier-3).
    for (const entry of picked) {
      if (globalKey && selectionKey(entry) === globalKey) continue;
      add(entry);
    }

    // Tier-3: global recovery backup, then same-account default as the very last resort.
    if (globalBackup) add(globalBackup);
    if ((scope === "model" || scope === "credits") && (isPoolDriver ? (picked.length > 0 || out.length > 0) : picked.length > 0)) {
      const sameAccountDefault = picked.find((entry) => entry.instanceId === current.instanceId && entry.model === current.models.default);
      add(sameAccountDefault ?? { instanceId: current.instanceId, model: current.models.default });
    }
    return { backups: out, skipped: left };
  }

  function backups(
    botId: string,
    from: ModelSelection,
    scope: TakeoverScope = "engine",
    approval?: ApprovalMode,
    chosen?: readonly ModelSelection[],
    opts?: WeighBackupsOptions,
  ): ModelSelection[] {
    return weighBackups(botId, from, scope, approval, chosen, opts).backups;
  }

  const passedOver = (bot: Bot, from: ModelSelection, scope: TakeoverScope, left: readonly SkippedBackup[]): void => {
    for (const { selection, why, detail } of left) {
      // A status reason or a refusal may carry an engine's address with its credential in it.
      (deps.log ?? console.warn)(redactSecretsInText(`limit takeover: ${bot.name} (${bot.id}) on ${from.instanceId}/${from.model} (${scope}) passed over backup ${selection.instanceId}/${selection.model}: ${why}${detail ? ` (${detail})` : ""}`));
    }
  };

  const label = (selection: ModelSelection, from: ModelSelection) => (selection.instanceId === from.instanceId
    ? `${deps.engineName(selection.instanceId)} ${selection.model}` : deps.engineName(selection.instanceId));
  /** What refused, as the person knows it: the AI, or for one model's own limit that AI's model. */
  const refusedName = (from: ModelSelection, scope: TakeoverScope) => (scope === "model" || scope === "credits"
    ? `${deps.engineName(from.instanceId)} ${from.model}` : deps.engineName(from.instanceId));

  /** Once for this stretch of `from`'s limit or sign-out, and for a sign-out again every SIGNED_OUT_REPEAT_MS: which AI carries
   * on for `bot` meanwhile, or that it waits. The words told, or null when there is nothing to say now. */
  const tell = (bot: Bot, from: ModelSelection, facts: { resetsAt?: number; scope?: TakeoverScope; backup?: ModelSelection }): string | null => {
    const scope = facts.scope ?? "engine";
    const signOut = scope === "signed-out";
    const first = notices.first(bot.id, limitedKey(from, scope), signOut ? now() + SIGNED_OUT_STRETCH_MS : facts.resetsAt);
    const scheduled = signOut && notices.due(EVERY_BOT, limitedKey(from, scope), SIGNED_OUT_REPEAT_MS);
    if (!first && !scheduled) return null;
    const backup = facts.backup ? { backup: label(facts.backup, from) } : {};
    const stuck = signOut && !facts.backup ? (deps.botsOn?.(from.instanceId) ?? []).filter((one) => backups(one.id, one.modelSelection, "signed-out", approvalModeFor(one)).length === 0).map((one) => one.name) : [];
    const text = signOut ? signedOutNoticeText({ engine: refusedName(from, scope), bot: bot.name, where: deps.where ?? "on this computer", ...backup, ...(stuck.length ? { stuck } : {}) })
      : limitNoticeText({ engine: refusedName(from, scope), bot: bot.name, ...(facts.resetsAt ? { resetsAt: facts.resetsAt } : {}), ...(scope === "credits" ? { credits: true } : {}), ...backup });
    deps.tell(bot, text);
    return text;
  };

  /** A conversation of `botId` moved from `from` to `to` because `from` was limited or signed out; it goes back once
   * that ends. */
  const moved = (botId: string, threadId: string, from: ModelSelection, to: ModelSelection, resetsAt?: number, scope?: TakeoverScope): void => {
    deps.record({ botId, threadId, from, to, resetsAt: resetsAt ?? null, at: now(), ...(scope === "signed-out" ? { why: "signed-out" as const } : {}),
      ...(scope === "engine" && deps.meterOnly?.(from.instanceId, from.model) ? { meter: true as const } : {}) });
  };

  /** A turn on `selection` worked for this bot: its engine's next limit is a new stretch, and it is plainly signed in. */
  const worked = (botId: string, selection: ModelSelection): void => {
    for (const who of [botId, incidentKey(botId)]) {
      notices.ended(who, selection.instanceId);
      notices.ended(who, modelKey(selection));
    }
    if (heldModels.delete(modelKey(selection))) save();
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

  function heldAtStart(bot: ThreadBot, selection: ModelSelection, recovering = false, chosen?: readonly ModelSelection[]): { scope: TakeoverScope; resetsAt?: number } | null {
    const held = holdOn(selection);
    if (!held) return null;
    const carries = (deps.enabled?.() ?? true) && backups(bot.id, selection, held.scope, approvalModeFor(bot), chosen).length > 0;
    return carries || (recovering && held.scope !== "signed-out") ? held : null;
  }

  function carryOnRows(bot: Bot, from: ModelSelection, to: ModelSelection, facts: { scope: TakeoverScope; resetsAt?: number }): CarriedOnRow[] {
    const told = tell(bot, from, { ...facts, backup: to });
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
     * and at most MODEL_HOLD_MS. */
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
    /** Every runtime event of a bot's thread, with the model its turn ran on: a model's own limit holds that model, a
     * refused sign-in holds the AI, and a turn that works ends what held it. */
    noteRuntimeEvent(botId: string, selection: ModelSelection | undefined, event: RuntimeEvent): void {
      if (event.type === "runtime.error" && event.setup) setupSaid.set(event.threadId, event.message);
      const said = event.type === "turn.completed" || event.type === "session.exited" ? setupSaid.get(event.threadId) : undefined;
      if (said !== undefined) setupSaid.delete(event.threadId);
      if (!selection) return;
      if (event.type === "runtime.error" && (event.limit === "model" || event.limit === "credits")) {
        for (const model of event.limitModels?.length ? event.limitModels : [selection.model]) holdModel({ ...selection, model }, event.limit, event.limitResetsAt);
      }
      else if (event.type === "turn.completed" && event.ok) worked(botId, selection);
      else if (event.type === "turn.completed" && signedOutStop(event.stopReason, said)) noteSignedOut(selection.instanceId);
    },
    tell,
    moved,
    /** A turn refused at its start (a limit, or a sign-out) runs on `to` now: the conversation goes back once that ends,
     * the person hears it once, and these are the rows its conversation shows: one line, and for a sign-out told here,
     * the notice whose Sign in fixes it. */
    carriedOn(bot: Bot, threadId: string, from: ModelSelection, to: ModelSelection, facts: { scope: TakeoverScope; resetsAt?: number }): CarriedOnRow[] {
      moved(bot.id, threadId, from, to, facts.resetsAt, facts.scope);
      return carryOnRows(bot, from, to, facts);
    },
    /** Before a turn on `selection`: when what holds that AI is already known and one of `chosen` can take the turn, that
     * backup and what held it; the backups passed over are logged. Null when the turn goes to `selection` as usual. */
    takeoverAtStart(bot: ThreadBot, selection: ModelSelection, chosen: readonly ModelSelection[]): { to: ModelSelection; scope: TakeoverScope; resetsAt?: number } | null {
      const held = holdOn(selection);
      if (!held || !(deps.enabled?.() ?? true)) return null;
      const { backups: usable, skipped } = weighBackups(bot.id, selection, held.scope, approvalModeFor(bot), chosen);
      passedOver(bot, selection, held.scope, skipped);
      return usable[0] ? { to: usable[0], ...held } : null;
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
