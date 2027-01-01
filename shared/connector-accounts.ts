/** Composio's lifecycle of a connected account
 *  (https://docs.composio.dev/docs/authentication#connection-lifecycle): only ACTIVE can be used, and these four need
 *  the person to sign in again. A status of any other name says nothing either way. */
const WORKS = /^active$/i;
const SIGNED_OUT = /^(?:expired|revoked|inactive|failed)$/i;

export const accountWorks = (status: string | undefined): boolean => WORKS.test(status ?? "");
export const accountSignedOut = (status: string | undefined): boolean => SIGNED_OUT.test(status ?? "");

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
