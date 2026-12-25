// Who a usage row was spent for, in which department and for which SDK tenant. A routine's row names the person who wrote
// the routine (on a Team Cloud), and work a teammate did for a delegating turn names the person whose turn started the
// job, followed down the trace's parent links; the department is the bot's when the row is booked, so moving a bot later
// never rewrites what was spent. The tenant is the one the bot was installed for when its turn started, so a customer
// removed while it runs still pays for it; work such a bot hands to a bot of no tenant counts as the tenant's.
import type { UsageRow } from "./usage-ledger.ts";

const REMEMBERED_TURNS = 5_000;

export interface UsageAttributionDeps {
  /** The bot's department now; blank or missing is none. */
  section(botId: string): string | undefined;
  /** The email of the person who wrote the routine, when known. */
  routineWriter(routineId: string): string | undefined;
  /** What started the conversation's current turn: a parent still running has no row yet. */
  threadTrigger?(threadId: string): UsageRow["trigger"] | undefined;
  /** The SDK tenant the bot is installed for now, as the server's own installation record has it. */
  tenant?(botId: string): string | undefined;
  /** The bot whose conversation this is. */
  threadBot?(threadId: string): string | undefined;
}

export function createUsageAttribution(deps: UsageAttributionDeps) {
  const turnPerson = new Map<string, string>();
  const turnTenant = new Map<string, string>();
  const remember = (turns: Map<string, string>, turnId: string | undefined, value: string | undefined) => {
    if (!turnId || !value) return;
    turns.delete(turnId);
    turns.set(turnId, value);
    if (turns.size > REMEMBERED_TURNS) turns.delete(turns.keys().next().value!);
  };
  const tenantOf = (botId: string | undefined) => botId === undefined ? undefined : deps.tenant?.(botId);
  const handedOn = (parent: UsageRow["parent"]) => parent && (turnTenant.get(parent.turnId) ?? tenantOf(deps.threadBot?.(parent.threadId)));

  function began(turn: { botId: string | undefined; turnId: string; parent?: UsageRow["parent"] }): void {
    remember(turnTenant, turn.turnId, tenantOf(turn.botId) ?? handedOn(turn.parent));
  }

  function booked<Row extends Pick<UsageRow, "botId" | "trigger" | "turnId" | "parent">>(row: Row): Row & Pick<UsageRow, "section" | "tenant"> {
    const section = deps.section(row.botId)?.trim();
    const tenant = (row.turnId ? turnTenant.get(row.turnId) : undefined) ?? tenantOf(row.botId) ?? handedOn(row.parent) ??
      (row.trigger.kind === "bot" ? tenantOf(row.trigger.botId) : undefined);
    let trigger = row.trigger;
    if (trigger.kind === "routine" && !trigger.email && trigger.routineId) {
      const email = deps.routineWriter(trigger.routineId);
      if (email) trigger = { ...trigger, email };
    } else if (trigger.kind !== "user" && trigger.kind !== "routine" && !trigger.email && row.parent) {
      // A teammate can finish before the turn that delegated to it is booked.
      const parentTrigger = deps.threadTrigger?.(row.parent.threadId);
      const email = turnPerson.get(row.parent.turnId) ?? (parentTrigger ? personOf(parentTrigger) : undefined);
      if (email) trigger = { ...trigger, email };
    }
    remember(turnPerson, row.turnId, personOf(trigger));
    remember(turnTenant, row.turnId, tenant);
    return { ...row, trigger, ...(section ? { section } : {}), ...(tenant ? { tenant } : {}) };
  }

  return { began, booked };
}

/** The person a row was spent for, if any. */
export function personOf(trigger: UsageRow["trigger"]): string | undefined {
  return trigger.email;
}
