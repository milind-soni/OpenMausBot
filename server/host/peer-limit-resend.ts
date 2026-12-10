import { approvalModeFor } from "../../shared/approval-mode.ts";
import { recoveryCapabilityError } from "../automatic-recovery.ts";
import {
  MAX_FAILOVER_HOPS,
  selectionKey,
  type FailoverContext,
  type InstanceConfigMap,
  type SelectionKey,
} from "../contracts.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { limitBackupAllowed, pauseBeforePoolSwitch, poolFailoverDelayMs } from "../limit-failover.ts";
import { turnLimitScope, type QuotaSwitchDeps, type SettledTurn } from "../quota-switch.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { nothingRan, type TurnStops } from "../turn-outcome.ts";
import type { LimitTakeover, TakeoverScope } from "./limit-takeover.ts";

/** The start options a bot-to-bot turn keeps when it is resent: all of them, so it never gains authority. */
export interface PeerTurnOpts<Outcome> {
  threadId?: string;
  userMessage?: Message;
  editedMessageId?: string;
  peerAsk?: unknown;
  cardContinuation?: boolean;
  coordination?: { id: string; resumed?: unknown; settle?: (outcome: Outcome) => void };
  onSettled?: (outcome: Outcome) => void;
  computerSelectionContinuation?: unknown;
  goalRunId?: string;
  automationSource?: unknown;
  compactOnly?: boolean;
  /** This bot-to-bot turn is already the one resend on the backup AI. */
  peerLimitResent?: boolean;
  /** Multi-hop failover state carried across retries. */
  failover?: FailoverContext;
}

/** A bot-to-bot turn (a relayed ask or a teammate's assignment) that may go to the bot's backup AI once. */
export interface PeerTurn<Opts> {
  generation: string;
  botId: string;
  threadId: string;
  text: string;
  opts: Opts;
  userMessage: Message;
  /** The last person/peer line when the turn began: a newer one wins over a stale resend. */
  latestUser?: string;
  since: number;
}

export interface Claimed<Opts, Outcome> extends PeerTurn<Opts> {
  scope: Exclude<TakeoverScope, "signed-out">;
  /** The failed attempt's outcome, reported when the resend cannot run. */
  held?: Outcome;
  turnId?: string;
  stopError?: string;
}

type EndedTurn = SettledTurn & { threadId: string; turnId?: string; ok: boolean };

export interface PeerLimitResendDeps<Opts, Outcome> {
  store: Pick<Store, "botByThread" | "projectBotForTask" | "taskByThread" | "activePath" | "appendMessage" | "switchTaskModel">;
  registry: Pick<ProviderRegistry, "get">;
  takeover(): Pick<LimitTakeover, "weighBackups" | "passedOver" | "carriedOn">;
  turnStops: Pick<TurnStops, "read" | "failureCause">;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  providerConfigs(): InstanceConfigMap;
  quotaSwitchEnabled(): boolean;
  policyModelRefusal(instance: { instanceId: string; driverKind: string }): string | undefined;
  checkedTaskModelSwitch(
    current: BotRecord, raw: unknown, updateBotDefault: boolean, resetApprovalToAsk: boolean, requireAvailableModel?: boolean,
  ): ReturnType<QuotaSwitchDeps["gate"]>;
  /** Throws when the spend cap is reached. */
  assertWithinBudget(): void;
  /** A teammate's hand-off: its node has a parent. */
  handedOff(nodeId: string): boolean;
  /** A thread a guest drives. */
  guest(threadId: string): boolean;
  /** The thread's running turn generation. */
  generation(threadId: string): string | undefined;
  /** A busy thread, queued steering, the person's Stop or a bot they paused: a resend never runs over them. */
  blocked(botId: string, threadId: string): boolean;
  /** The status row, in the thread's language, saying the resend could not run and why. */
  failedLine(threadId: string, detail: string): string;
  /** Override for same-driver pool failover delay; defaults to human-paced 30s–120s jitter. */
  poolSwitchDelayMs?: (from: { instanceId: string; driverKind: string }, to: { instanceId: string; driverKind: string }) => number;
  /** Reports a hand-off's outcome (settleDirectCoordination). */
  settle(generation: string, outcome: Outcome): void;
  /** Lets go of the failed attempt's hand-off: the resend owns its result. */
  release(generation: string): void;
  startTurn(botId: string, text: string, opts: Opts): Promise<unknown>;
}

/** A hand-off's outcome with the note ended() or bound() gave, if any. */
export function withLimitNote<O extends { text: string }>(outcome: O, note: string | undefined): O {
  return note ? { ...outcome, text: outcome.text ? `${outcome.text}\n\n${note}` : note } : outcome;
}

/**
 * Resends a bot-to-bot turn once to the bot's backup AI when its own AI hit a usage limit before anything ran. The
 * resend keeps the turn's options as they were (sender, provenance, the hand-off it answers), so it never gains authority.
 */
export function createPeerLimitResend<Opts extends PeerTurnOpts<Outcome>, Outcome extends { ok: boolean; text: string }>(deps: PeerLimitResendDeps<Opts, Outcome>) {
  const { store, registry } = deps;
  /** The thread's running bot-to-bot turn. */
  const running = new Map<string, PeerTurn<Opts>>();
  /** Turns that met a limit before anything ran, until their resend is taken. */
  const claimed = new Map<string, Claimed<Opts, Outcome>>();
  /** A tracked turn's end that came before its dispatch named the turn, until the dispatch binds it. */
  const unbound = new Map<string, { event: EndedTurn; capped: boolean }>();
  /** Generations whose thread settled before their turn's end was bound: the bind resends at once. */
  const settledEarly = new Set<string>();

  /** At a turn's start: follows a relayed ask or a teammate's assignment, never the person's own, a routine's or a guest's. */
  function track(turn: Omit<PeerTurn<Opts>, "since">): void {
    const { opts } = turn;
    const hopCount = opts.failover?.hopCount ?? 0;
    const maxHops = opts.failover?.maxHops ?? MAX_FAILOVER_HOPS;
    if (hopCount >= maxHops || opts.computerSelectionContinuation || opts.goalRunId || opts.automationSource || opts.compactOnly
      || opts.coordination?.resumed || deps.guest(turn.threadId)) return;
    if (opts.coordination ? !deps.handedOff(opts.coordination.id) : opts.cardContinuation || !(opts.peerAsk ?? turn.userMessage.peerAsk)) return;
    running.set(turn.threadId, { ...turn, since: Date.now() });
    unbound.delete(turn.threadId);
  }

  /** The backup AI that takes this bot's next turn after `scope`'s limit, if one can. */
  function nextBackup(current: BotRecord, scope: Claimed<Opts, Outcome>["scope"], logSkipped: boolean) {
    const from = current.modelSelection, instance = registry.get(from.instanceId);
    const { backups, skipped } = deps.takeover().weighBackups(current.id, from, scope, approvalModeFor(current));
    if (logSkipped) deps.takeover().passedOver(current, from, scope, skipped);
    return backups.find(candidate => {
      const target = registry.get(candidate.instanceId);
      return target?.enabled && (candidate.instanceId !== from.instanceId || candidate.model !== from.model)
        && (candidate.instanceId === from.instanceId ? scope !== "engine" : !instance || limitBackupAllowed(instance, target, deps.providerConfigs()[candidate.instanceId], deps.providerConfigs()[from.instanceId]));
    });
  }

  /** For the asking bot: the limit came after the turn had done part of the work, so it is not resent (no double actions). */
  function partlyRanNote(botId: string, threadId: string, scope: Claimed<Opts, Outcome>["scope"]): string {
    const current = store.projectBotForTask(botId, threadId), backup = current && nextBackup(current, scope, false);
    const next = backup ? `Its backup AI, ${registry.get(backup.instanceId)?.displayName ?? backup.instanceId} (${backup.model}), takes its next work.`
      : "It can take new work once its limit resets or a backup AI is set for it.";
    return `The bot hit its AI usage limit partway through this work, after it had already done part of it, so it was not sent again automatically. ${next} Check what it finished and send again only what is left.`;
  }

  /**
   * At the turn's end, before its hand-off hears the outcome: keeps it for a resend only for a usage limit met before anything
   * ran. A limit met after the turn had done something returns the note its hand-off's outcome carries instead.
   */
  function ended(event: EndedTurn, generation: string, capped: boolean): string | undefined {
    const turn = running.get(event.threadId);
    if (turn?.generation !== generation) return;
    running.delete(event.threadId);
    unbound.delete(event.threadId);
    const settled = settledEarly.delete(generation);
    // Held only where the bot's own turn end resends it or reports the failure (never a room's thread).
    const stop = event.ok || capped || !store.botByThread(event.threadId) || !deps.quotaSwitchEnabled() ? undefined : deps.turnStops.read(event.threadId, event.turnId);
    const scope = stop && turnLimitScope(event, stop.flags, deps.turnStops.failureCause(event));
    if (!scope || scope === "signed-out") return;
    if (!nothingRan(store.activePath(event.threadId), turn.since, event.turnId, stop?.error)) return partlyRanNote(turn.botId, event.threadId, scope);
    claimed.set(event.threadId, { ...turn, scope, turnId: event.turnId, stopError: stop?.error });
    // The thread settled before the dispatch named this turn: resend now, once its hand-off has held the outcome.
    if (settled) setImmediate(() => resend(event.threadId));
  }

  /** A tracked thread's turn ended before its dispatch named the turn: kept until bound() gives its generation. */
  function endedUnbound(event: EndedTurn, capped: boolean): void {
    if (event.turnId && running.has(event.threadId)) unbound.set(event.threadId, { event, capped });
  }

  /** The dispatch named the turn after it had already ended: judges that end as ended() would have. */
  function bound(threadId: string, turnId: string, generation: string): string | undefined {
    const early = unbound.get(threadId);
    if (early?.event.turnId !== turnId) return;
    return ended(early.event, generation, early.capped);
  }

  /** Keeps the failed attempt's outcome for its hand-off while the resend is pending; false when none is. */
  function hold(generation: string, outcome: Outcome): boolean {
    const turn = [...claimed.values()].find((candidate) => candidate.generation === generation);
    if (!turn) return false;
    turn.held ??= outcome;
    return true;
  }

  /** The claimed turn, once: whoever takes it resends it or settles its held outcome. */
  function take(threadId: string): Claimed<Opts, Outcome> | undefined {
    const turn = claimed.get(threadId);
    claimed.delete(threadId);
    return turn;
  }

  /** Once the turn has settled: resends a claimed turn on the backup AI; true when it will. Otherwise its hand-off hears the failure as before. */
  function resend(threadId: string, generation?: string): boolean {
    const turn = take(threadId);
    if (!turn) {
      // Settled before its end was bound to this generation: the bind resends instead.
      if (generation && running.get(threadId)?.generation === generation && unbound.has(threadId)) settledEarly.add(generation);
      return false;
    }
    const giveUp = (detail?: string): false => {
      if (detail && store.taskByThread(turn.botId, threadId)) store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: deps.failedLine(threadId, detail), ok: false } });
      if (turn.held) deps.settle(turn.generation, turn.held);
      return false;
    };
    if (deps.generation(threadId) !== turn.generation) return giveUp();
    setImmediate(async () => {
      // Stop, deletion, a new send, or any replacement generation wins.
      const staleOrCancelled = () => {
        const latest = store.projectBotForTask(turn.botId, threadId);
        return !latest || deps.generation(threadId) !== turn.generation || deps.blocked(turn.botId, threadId)
          || Boolean(turn.latestUser && store.activePath(threadId).findLast(m => m.role === "user" && m.kind === "text")?.id !== turn.latestUser)
          || !nothingRan(store.activePath(threadId), turn.since, turn.turnId, turn.stopError);
      };
      if (staleOrCancelled()) return giveUp();
      const current = store.projectBotForTask(turn.botId, threadId)!;
      const from = current.modelSelection, instance = registry.get(from.instanceId);
      const prevCtx = turn.opts.failover;
      const attempted = new Set<SelectionKey>(prevCtx?.attemptedKeys ?? []);
      attempted.add(selectionKey(from));
      const hopCount = prevCtx?.hopCount ?? 0;
      const maxHops = prevCtx?.maxHops ?? MAX_FAILOVER_HOPS;
      if (hopCount >= maxHops) return giveUp();
      const { backups, skipped } = deps.takeover().weighBackups(turn.botId, from, turn.scope, approvalModeFor(current), undefined, {
        excludeKeys: attempted,
        autoDiscoverSameModelPool: true,
      });
      deps.takeover().passedOver(current, from, turn.scope, skipped);
      const backup = backups.find(candidate => {
        const target = registry.get(candidate.instanceId);
        return target?.enabled && !attempted.has(selectionKey(candidate))
          && (candidate.instanceId !== from.instanceId || candidate.model !== from.model || candidate.variant !== from.variant)
          && (candidate.instanceId === from.instanceId ? turn.scope !== "engine" : !instance || limitBackupAllowed(instance, target, deps.providerConfigs()[candidate.instanceId]));
      });
      if (!backup) return giveUp();
      const checked = deps.checkedTaskModelSwitch(current, backup, false, false, true);
      const target = checked.ok ? registry.get(checked.selection.instanceId) : null;
      const refusal = !checked.ok ? checked.error : !target || !target.enabled ? "The backup AI is unavailable."
        : !store.taskByThread(turn.botId, threadId)?.cwd ? "This older thread has no pinned working folder. Choose its backup manually."
        : deps.policyModelRefusal(target) ?? (instance ? recoveryCapabilityError(
          { driverKind: instance.driverKind, capabilities: instance.adapter.capabilities },
          { driverKind: target.driverKind, capabilities: target.adapter.capabilities }) : undefined);
      if (refusal || !checked.ok || !target) return giveUp(refusal);
      if (instance) {
        const delayMs = (deps.poolSwitchDelayMs ?? poolFailoverDelayMs)(instance, target);
        const keptWaiting = await pauseBeforePoolSwitch({
          from: instance,
          to: target,
          delayMs,
          cancelled: staleOrCancelled,
          onWait: (waitSec, toName) => store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: `notice: waiting ${waitSec}s before switching to ${toName}`, ok: true } }),
        });
        if (!keptWaiting || staleOrCancelled()) return giveUp();
      }
      try {
        deps.assertWithinBudget();
        store.switchTaskModel(turn.botId, threadId, checked.selection, false, false, { ...deps.hostedModels?.resetTask(from, checked.selection), rewound: true });
      } catch (error) {
        return giveUp(error instanceof Error ? error.message : String(error));
      }
      for (const tool of deps.takeover().carriedOn(current, threadId, from, checked.selection, { scope: turn.scope })) store.appendMessage(threadId, { role: "bot", kind: "activity", tool });
      deps.release(turn.generation);
      void deps.startTurn(turn.botId, turn.text, {
        ...turn.opts,
        threadId,
        userMessage: turn.userMessage,
        editedMessageId: undefined,
        failover: {
          originSelection: prevCtx?.originSelection ?? from,
          attemptedKeys: [...attempted],
          hopCount: hopCount + 1,
          maxHops,
        },
      }).catch(error => {
        const detail = error instanceof Error ? error.message : String(error), why = `Could not resend this to the backup AI: ${detail}`;
        (turn.opts.coordination?.settle ?? turn.opts.onSettled)?.({ ok: false, text: turn.held ? `${turn.held.text} ${why}` : why } as Outcome);
        if (store.taskByThread(turn.botId, threadId)) store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: deps.failedLine(threadId, detail), ok: false } });
      });
    });
    return true;
  }

  return { track, ended, endedUnbound, bound, hold, resend };
}
