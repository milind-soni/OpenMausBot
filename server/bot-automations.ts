// A bot's schedules, webhooks, app events and waits live and die with it, however the bot is deleted.
import type { AppTriggerManager } from "./app-triggers.ts";
import type { RoutineManager } from "./routines.ts";
import type { WaitManager } from "./waits.ts";
import type { WebhookManager } from "./webhooks.ts";

interface Automations {
  routines: Pick<RoutineManager, "removeForBot" | "listRoutines" | "listRuns">;
  webhooks: Pick<WebhookManager, "removeForBot" | "list">;
  /** App events: removing one also releases its watch on the connected-apps service. */
  apps?: Pick<AppTriggerManager, "list" | "remove">;
  waits?: Pick<WaitManager, "removeForBot" | "owners">;
}

interface Bots {
  readonly bots: readonly { id: string }[];
  bot(id: string): unknown;
  onChange(listener: (change: { type: string; botId?: string }) => void): unknown;
}

export interface AutomationLifecycle {
  settled(): Promise<void>;
}

/** Accepts cleanup work into a FIFO queue synchronously before returning. Each work item attempts
 * routines, webhooks, waits and every app even if routines reject. After all cleanup completes,
 * the work item rejects on failure. The queue tail recovers so later work runs. */
function enqueueCleanup(
  queue: { tail: Promise<void>; settledTail: Promise<void>; firstFailure: Error | null },
  botId: string,
  automations: Automations,
): void {
  const work = queue.tail.then(async () => {
    let failure: Error | null = null;
    // Attempt routines first; log failure visibly but continue to webhooks/waits/apps.
    try {
      await automations.routines.removeForBot(botId);
    } catch (error) {
      console.error(`automations: could not remove deleted bot ${botId}'s routines yet`, error);
      failure = error instanceof Error ? error : new Error(String(error));
    }
    // Webhooks
    try {
      await automations.webhooks.removeForBot(botId);
    } catch (error) {
      console.error(`automations: could not remove deleted bot ${botId}'s webhooks yet`, error);
      if (!failure) failure = error instanceof Error ? error : new Error(String(error));
    }
    // Waits
    if (automations.waits) {
      try {
        await automations.waits.removeForBot(botId);
      } catch (error) {
        console.error(`automations: could not remove deleted bot ${botId}'s waits yet`, error);
        if (!failure) failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    // Every app even if routines rejected
    for (const trigger of automations.apps?.list().filter((candidate) => candidate.botId === botId) ?? []) {
      try {
        await automations.apps!.remove(trigger.id);
      } catch (error) {
        console.error(`automations: could not remove deleted bot ${botId}'s app event yet`, error);
        if (!failure) failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (failure) {
      queue.firstFailure ??= failure;
      throw failure;
    }
  });
  // Recovered tail: a rejection does not poison later work
  queue.tail = work.then(() => {}, () => {});
  // settledTail tracks the original work for settled() to await
  queue.settledTail = queue.settledTail.then(() => work, () => work);
}

/** Removes automations whose bot is already gone, then each deleted bot's from now on. With no bot loaded at all nothing
 * is removed at start, so an unreadable bots.json never reads as "every bot was deleted".
 * Returns {settled} that awaits the accepted tail and rejects on failure. */
export function tieAutomationsToBots(store: Bots, automations: Automations): AutomationLifecycle {
  const queue: { tail: Promise<void>; settledTail: Promise<void>; firstFailure: Error | null } = {
    tail: Promise.resolve(), settledTail: Promise.resolve(), firstFailure: null,
  };
  if (store.bots.length) {
    const owners = [...automations.routines.listRoutines(), ...automations.routines.listRuns(), ...automations.webhooks.list(), ...automations.apps?.list() ?? []];
    for (const botId of new Set([...owners.map((owner) => owner.botId), ...automations.waits?.owners() ?? []])) {
      if (!store.bot(botId)) enqueueCleanup(queue, botId, automations);
    }
  }
  store.onChange((change) => {
    if (change.type === "bot.deleted" && change.botId) enqueueCleanup(queue, change.botId, automations);
  });
  return {
    settled: async () => {
      await queue.settledTail;
      if (queue.firstFailure) throw queue.firstFailure;
    },
  };
}