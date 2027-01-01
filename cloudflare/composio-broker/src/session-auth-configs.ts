import { accountWorks } from "../../../shared/connector-accounts";
import type { ConnectedAccountResponse } from "./common";

/** Toolkit slug -> auth config id. */
export type AuthConfigMap = Record<string, string>;

/** Composio's slug is `twitter`; saved cards and model calls may still say `x`. */
export function canonicalToolkitSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  return normalized === "x" ? "twitter" : normalized;
}

const appOf = (account: ConnectedAccountResponse) => canonicalToolkitSlug(account.toolkit?.slug ?? "");
const works = (account: ConnectedAccountResponse) => accountWorks(account.status) && !account.is_disabled;
/** Nobody can sign in under an auth config that is switched off, but the accounts under it may go on working
 *  (https://docs.composio.dev/reference/sdk-reference/typescript/auth-configs#disable). */
const canName = (account: ConnectedAccountResponse) => works(account) && !account.auth_config?.is_disabled;

/** The auth config a person's Session has to name for each app the project has its own one for. A Session uses only the
 *  accounts made under the one it names (https://docs.composio.dev/docs/authentication/session-cant-find-account), so
 *  whoever has no working account under the project's keeps the one that theirs works under
 *  (https://docs.composio.dev/docs/migration-guide/managed-to-own-app).
 *
 *  `accounts`: null when they are not known. `named`: what the Session they have names. It decides between accounts under
 *  several others, so that whichever was updated last does not move the person from Session to Session. */
export function chooseAuthConfigs(project: AuthConfigMap, accounts: readonly ConnectedAccountResponse[] | null, named: AuthConfigMap): AuthConfigMap {
  const latestFirst = accounts?.filter(canName).sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
  return Object.fromEntries(Object.entries(project).map(([app, own]) => {
    if (!latestFirst) return [app, named[app] ?? own];
    const under = latestFirst.filter((account) => appOf(account) === app).map((account) => account.auth_config?.id);
    if (under.includes(own)) return [app, own];
    // An account that came without its auth config may be under the named one.
    const kept = under.includes(named[app]) || under.includes(undefined) ? named[app] : undefined;
    return [app, kept ?? under.find(Boolean) ?? own];
  }));
}

/** Whether a working account needs an auth config that the Session does not name. */
export function outgrown(chosen: AuthConfigMap, named: AuthConfigMap, accounts: readonly ConnectedAccountResponse[]): boolean {
  return Object.entries(chosen).some(([app, id]) => named[app] !== id && accounts.some((account) => appOf(account) === app && canName(account)));
}

/** The person's accounts as a Session that names `named` finds them. One that is ACTIVE although the Session cannot use it
 *  is INACTIVE: only a new sign-in brings that app back. Nothing is judged while it is not known what the Session names, or
 *  when the project has no auth configs to name. `unusable`: the ids of those accounts. */
export function accountsUnder(named: AuthConfigMap | undefined, accounts: readonly ConnectedAccountResponse[]) {
  const unusable = new Set<string>();
  if (!named || !Object.keys(named).length) return { accounts, unusable };
  return {
    accounts: accounts.map((account) => {
      const wanted = named[appOf(account)], has = account.auth_config?.id;
      if (!accountWorks(account.status) || (works(account) && (!wanted || !has || has === wanted))) return account;
      if (account.id) unusable.add(account.id);
      return { ...account, status: "INACTIVE" };
    }),
    unusable,
  };
}
