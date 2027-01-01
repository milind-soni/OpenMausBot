// The connected accounts app-event automations are on: which one is meant, how it stands, and when it last worked.
import type { AppTriggerProblem } from "../shared/app-triggers.ts";
import { accountForBot, givenLabel, type NamedAccount } from "../shared/connector-account-link.ts";
import { accountSignedOut, accountWorks } from "../shared/connector-accounts.ts";
import { appLabel } from "./app-event-catalog.ts";
import { renewCopy } from "./app-trigger-drops.ts";
import { AppTriggerError } from "./app-trigger-error.ts";
import type { StoredTrigger } from "./app-trigger-file.ts";

export type TriggerAccount = NamedAccount;
export type ConnectedApps = Record<string, { connected: boolean; accounts: Array<TriggerAccount & { status: string }> }>;
type MayUse = (accountId: string) => boolean;

export const ACCOUNT_NOT_ALLOWED = "Its bot may no longer use this account. Allow it again under the bot's Access settings, or make the automation for an account the bot may use.";

const names = (accounts: TriggerAccount[]) => accounts.map(accountForBot).join(", ");
const working = (apps: ConnectedApps, app: string) => (apps[app]?.accounts ?? []).filter((account) => accountWorks(account.status));

/** The working account that `wanted` names: its id, its label, or its name in the app where only one has that name.
 *  Without it, the only one the bot may use. */
export function accountFor(apps: ConnectedApps, app: string, wanted: string | undefined, mayUse: MayUse): TriggerAccount {
  const accounts = working(apps, app);
  const label = appLabel(app);
  if (!accounts.length) throw new AppTriggerError(`${label} is not connected. Ask the person to connect ${label} first (COMPOSIO_MANAGE_CONNECTIONS shows them a card for it), then create the automation.`, 409);
  const allowed = accounts.filter((account) => mayUse(account.id));
  const refusal = () => new AppTriggerError(allowed.length
    ? `This bot may use only ${names(allowed)} in ${label}. Watch one of those, or ask the person to allow another account under the bot's Access settings.`
    : `This bot may use none of the connected ${label} accounts. Ask the person to allow one under the bot's Access settings.`, 403);
  if (wanted?.trim()) {
    const key = wanted.trim().toLowerCase();
    const called = allowed.filter((account) => account.name?.toLowerCase() === key);
    const match = accounts.find((account) => account.id === wanted.trim() || account.alias?.toLowerCase() === key) ?? (called.length === 1 ? called[0] : undefined);
    if (!match && called.length) throw new AppTriggerError(`${called.length} ${label} accounts are called ${wanted} (${called.map(({ id }) => id).join(", ")}). Pass the id of one as the account.`);
    if (!match) throw allowed.length < accounts.length ? refusal() : new AppTriggerError(`No connected ${label} account is called ${wanted}. The accounts are: ${names(accounts)}.`);
    if (!allowed.includes(match)) throw refusal();
    return match;
  }
  if (!allowed.length) throw refusal();
  if (allowed.length > 1) {
    throw new AppTriggerError(`${allowed.length === accounts.length ? "The person has" : "This bot may use"} ${allowed.length} ${label} accounts (${names(allowed)}). Ask which one, then pass account.`);
  }
  return allowed[0]!;
}

/** How an account stands in the list; null while its status says nothing either way. */
export function accountStands(apps: ConnectedApps, app: string, accountId: string): "works" | "signed-out" | "gone" | null {
  const account = apps[app]?.accounts.find(({ id }) => id === accountId);
  if (!account) return "gone";
  return accountWorks(account.status) ? "works" : accountSignedOut(account.status) ? "signed-out" : null;
}

/** What the person has to do about an account that cannot be used; it stays from when it was first seen. */
export function accountProblem(apps: ConnectedApps, { app, accountId, problem }: Pick<StoredTrigger, "app" | "accountId" | "problem">, mayUse: MayUse, now: number): AppTriggerProblem {
  const chooseAccount = accountStands(apps, app, accountId) === "gone" && working(apps, app).some(({ id }) => mayUse(id));
  return { kind: "reconnect", at: problem?.kind === "reconnect" ? problem.at : now, ...(chooseAccount ? { chooseAccount } : {}) };
}

export function switchAccount(trigger: StoredTrigger, account: TriggerAccount): void {
  trigger.accountId = account.id;
  const label = givenLabel(account.alias);
  if (label) trigger.accountLabel = label;
  else delete trigger.accountLabel;
  delete trigger.problem;
  renewCopy(trigger);
}

/** When each account was last seen working. */
export class WorkingAccounts {
  private readonly seenAt = new Map<string, number>();

  note(apps: ConnectedApps, readAt: number): void {
    for (const { accounts } of Object.values(apps)) {
      for (const { id, status } of accounts) if (accountWorks(status)) this.seenAt.set(id, Math.max(readAt, this.seenAt.get(id) ?? 0));
    }
  }

  workedAfter(accountId: string, at: number): boolean {
    return at < (this.seenAt.get(accountId) ?? 0);
  }
}
