import { revokesOnDelete, type RevocableAccount } from "../../../shared/connector-accounts";
import { composioRequest, listConnectedAccounts, refusedForGood, type ConnectedAccountResponse } from "./common";

/** `accounts` is null when Composio did not list them: for now, or for good with this project key. */
export type AccountsRead =
  | { accounts: ConnectedAccountResponse[]; failed?: undefined }
  | { accounts: null; failed: "now" | "for good" };

/** The person's connected accounts, of these apps or of all.
 *
 *  Security: the log line of a failed read holds its HTTP status only, never an id, a user, a URL or Composio's words. */
export async function readAccounts(env: Env, userId: string, apps: string[] = []): Promise<AccountsRead> {
  try {
    return { accounts: await listConnectedAccounts(env, userId, apps) };
  } catch (error) {
    console.error(JSON.stringify({ message: "connected accounts could not be listed", status: (error as { status?: number }).status ?? null }));
    return { accounts: null, failed: refusedForGood(error) ? "for good" : "now" };
  }
}

/** `all`: every connected account of the person, null when they are not known. */
export function deleteAccount(env: Env, account: RevocableAccount & { id: string }, all: readonly RevocableAccount[] | null) {
  const query = revokesOnDelete(account, all) ? "?revoke_on_delete=true" : "";
  return composioRequest(env, `/connected_accounts/${encodeURIComponent(account.id)}${query}`, { method: "DELETE" });
}
