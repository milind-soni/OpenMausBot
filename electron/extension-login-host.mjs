// MausBot's sign-in through this desktop app, as main wires it: the card's Connect with the code the person typed,
// renewals this computer's server asks for, and the account's remote sign-out reaching This computer's MausBot sessions.
import { createExtensionLoginMain, createGrantIssuers, createGrantRecord, grantPlaces, lendingIdFor } from "./extension-grants.mjs";

/**
 * `local`: this computer's server with main's owner capability. `account()`: the MausBot account client, if any.
 * `environments()`: the saved places; `myCloud()`: My Cloud's address. `lending()`: `{ environment, sharing }` for the
 * Chrome link's computer. `guard`: main's own-page check for IPC (localWorkspaceOnly).
 */
export function installExtensionLogin({ ipcMain, guard, local, log, recordStore, fetch, cookieFetch, account, environments, myCloud, cloudAsleep, lending }) {
  const extension = createExtensionLoginMain({
    local, log, record: createGrantRecord(recordStore), computerId: () => lendingIdFor(lending().environment, lending().sharing),
    places: () => {
      const state = account()?.state();
      const connected = state?.status === "connected";
      return grantPlaces({ environments: environments(), mine: myCloud(), accountId: connected ? state.account?.id ?? null : null, clouds: connected && Array.isArray(state.clouds) ? state.clouds : [] });
    },
    issue: createGrantIssuers({ fetch, cookieFetch, account, asleep: (place) => place.origin === myCloud() && cloudAsleep() }),
  });
  ipcMain.handle("extension-login:connect", guard("extension-login:connect", (_event, id, code) => extension.connect(String(id), String(code ?? ""))));
  let ended = null;
  return {
    receive: (message) => extension.receive(message),
    /** The account client's state: the Admin ending this computer's sign-in (sign out everywhere) signs MausBot out too. */
    accountChanged(state) {
      const id = state?.status === "reauth-required" && state.message === "access-ended" ? state.account?.id ?? null : null;
      if (id && id !== ended) void extension.accountEnded(id).catch((error) => log(`MausBot sign-out after the account's failed: ${error?.message ?? error}`));
      ended = id;
    },
  };
}
