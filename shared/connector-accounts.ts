/** Composio's lifecycle of a connected account
 *  (https://docs.composio.dev/docs/authentication#connection-lifecycle): only ACTIVE can be used, and these four need
 *  the person to sign in again. A status of any other name says nothing either way. */
const WORKS = /^active$/i;
const SIGNED_OUT = /^(?:expired|revoked|inactive|failed)$/i;

export const accountWorks = (status: string | undefined): boolean => WORKS.test(status ?? "");
export const accountSignedOut = (status: string | undefined): boolean => SIGNED_OUT.test(status ?? "");

/** Composio's schemes where the person signs in at the app. For the others, such as a key, its documentation does not say
 *  what an account's `displayName` is, so it is not read. */
export const SIGN_IN_SCHEMES = ["OAUTH1", "OAUTH2", "DCR_OAUTH"] as const;

const NAME_MAX = 200;

/** What the app itself calls a connected account, such as its address or login: Composio's `state.val.displayName`, filled in
 *  once the account works (https://docs.composio.dev/docs/authentication/manually-authenticating#identify-the-connected-account).
 *  One that is no single readable line counts as none. */
export function nameInApp(displayName: string | undefined): string | undefined {
  const name = displayName?.trim();
  return name && name.length <= NAME_MAX && /[^\p{C}\p{Z}]/u.test(name) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? name : undefined;
}

export interface RevocableAccount {
  id?: string;
  status?: string;
  toolkit?: { slug?: string };
}

const isGoogle = (account: RevocableAccount): boolean => /^(?:gmail|youtube|google.*)$/i.test(account.toolkit?.slug ?? "");

/** Whether deleting `account` may also withdraw the person's permission at the provider. One that is signed out has
 *  nothing left to withdraw. Google withdraws everything the person allowed the same project, so its other apps would be
 *  signed out too (https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke): a Google account is
 *  only deleted while another one works, or while `all`, the person's accounts, are not known. */
export function revokesOnDelete(account: RevocableAccount, all: readonly RevocableAccount[] | null): boolean {
  if (!accountWorks(account.status)) return false;
  if (!isGoogle(account)) return true;
  return all !== null && !all.some((other) => other.id !== account.id && isGoogle(other) && accountWorks(other.status));
}
