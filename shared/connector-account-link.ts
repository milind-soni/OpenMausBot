/** A Composio connected account as the accounts listing returns it. */
export interface LinkableAccount {
  id?: string;
  alias?: string | null;
  status?: string;
}

export type AccountLinkPlan =
  | { ok: true; alias?: string; replace: string[] }
  | { ok: false; status: 400 | 409; error: string };

const RETRY_LABEL = /^omb-retry-[0-9a-f-]+$/i;

/** The label of a sign-in the person gave none, beside accounts that don't work. */
export const retryLabel = (uuid: string): string => `omb-retry-${uuid}`;
export const isRetryLabel = (label: string): boolean => RETRY_LABEL.test(label);
/** The label of an account the person named, without one that only makes a nameless sign-in unique. */
export const givenLabel = (alias: string | undefined): string | undefined => (alias && !isRetryLabel(alias) ? alias : undefined);

export interface NamedAccount {
  id: string;
  alias?: string;
  /** What the app itself calls it, such as an address or a login. Only for the screens of whoever manages the connected
   *  apps: no call takes it, two accounts of an app can have the same one, and a bot is never told it, because it also
   *  works for people who may not know whose accounts these are. */
  name?: string;
}

const called = ({ id, alias, name }: NamedAccount): string => givenLabel(alias?.trim()) ?? name ?? id;

/** What a person knows an account by: the label they gave it, else its name in the app, else its id. Where another one of
 *  the app's `accounts` reads the same, its id is beside it. */
export function accountTitle(account: NamedAccount, accounts: readonly NamedAccount[]): string {
  const title = called(account), same = title.toLowerCase();
  return accounts.some((other) => other.id !== account.id && called(other).toLowerCase() === same) ? `${title} (${account.id})` : title;
}

export const ACCOUNT_ALIAS_REQUIRED = "Add an account alias so the existing connection is not replaced";

const USABLE = /^(active|initiated|initializing|pending)$/i;

const mayBeActive = (account: LinkableAccount) => !account.id || !account.status || /^active$/i.test(account.status);

/** How the next sign-in link for one toolkit is made. A label is required only beside a working account; an account
 *  that never finished or stopped working gives its label up, and is removed (`replace`) before the link is made. */
export function planAccountLink(
  toolkit: string,
  accounts: readonly LinkableAccount[],
  alias: string | undefined,
  maxAccounts: number,
  retryAlias: () => string,
): AccountLinkPlan {
  const sameAlias = alias ? accounts.filter((account) => account.alias?.trim().toLowerCase() === alias.toLowerCase()) : [];
  if (sameAlias.some(mayBeActive)) return { ok: false, status: 409, error: `Account alias "${alias}" is already in use for ${toolkit}` };
  const replace = sameAlias.flatMap((account) => account.id ? [account.id] : []);
  const usable = accounts.filter((account) => !sameAlias.includes(account) && USABLE.test(account.status ?? ""));
  if (usable.length >= maxAccounts) {
    return { ok: false, status: 409, error: `${toolkit} already has the maximum of ${maxAccounts} accounts` };
  }
  if (alias || !accounts.length) return { ok: true, alias, replace };
  if (accounts.some(mayBeActive)) return { ok: false, status: 400, error: ACCOUNT_ALIAS_REQUIRED };
  return { ok: true, alias: retryAlias(), replace };
}
