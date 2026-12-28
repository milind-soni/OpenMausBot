// Who a usage row was spent for, in which department and for which SDK tenant. A routine's row names the person who wrote
// the routine (on a Team Cloud), and work a teammate did for a delegating turn names the person whose turn started the
// job, followed down the trace's parent links; the department is the bot's when the row is booked, so moving a bot later
// never rewrites what was spent. The tenant is settled when the turn starts: the one its bot is installed for, else the
// one the turn that handed it the work ran for, else the one kept with the wait it follows, else none. Whatever happens to
// the bot meanwhile changes nothing, and a turn whose parent is no longer known counts for none: naming a tenant by guess
// could bill the wrong customer.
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
}

export function createUsageAttribution(deps: UsageAttributionDeps) {
  const turnPerson = new Map<string, string>();
  const turnTenant = new Map<string, string | null>();
  const remember = <Value>(turns: Map<string, Value>, turnId: string | undefined, value: Value | undefined) => {
    if (!turnId || value === undefined) return;
    turns.delete(turnId);
    turns.set(turnId, value);
    if (turns.size > REMEMBERED_TURNS) turns.delete(turns.keys().next().value!);
  };
  const tenantNow = (botId: string, parent: UsageRow["parent"], kept?: string) => deps.tenant?.(botId) ?? (parent && turnTenant.get(parent.turnId)) ?? kept ?? null;

  function began(turn: { botId: string | undefined; turnId: string; parent?: UsageRow["parent"]; tenant?: string }): void {
    if (turn.botId !== undefined) remember(turnTenant, turn.turnId, tenantNow(turn.botId, turn.parent, turn.tenant));
  }

  /** The tenant a turn began for. */
  const tenantOf = (turnId: string | undefined): string | undefined => (turnId && turnTenant.get(turnId)) || undefined;

  function booked<Row extends Pick<UsageRow, "botId" | "trigger" | "turnId" | "parent">>(row: Row): Row & Pick<UsageRow, "section" | "tenant"> {
    const section = deps.section(row.botId)?.trim();
    const atStart = row.turnId ? turnTenant.get(row.turnId) : undefined;
    const tenant = atStart === undefined ? tenantNow(row.botId, row.parent) : atStart;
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

  return { began, booked, tenantOf };
}

/** The person a row was spent for, if any. */
export function personOf(trigger: UsageRow["trigger"]): string | undefined {
  return trigger.email;
}
