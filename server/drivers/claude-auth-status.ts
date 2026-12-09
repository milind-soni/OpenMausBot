// What `claude auth status --json` says about the account a Claude instance runs on.
import type { ProviderSnapshot } from "../contracts.ts";
import { execCli } from "../procs.ts";
import { claudeBilling } from "./claude-billing.ts";

export const CLAUDE_LOGIN_REFUSED = "Claude's sign-in has expired. Sign in again in Settings → AI.";

/** `claude auth status` (and `initialize`) keep reporting a stored claude.ai login Anthropic refuses: an expired session
 * that could not refresh. Once a turn is refused, that login reads signed out until another replaces it: a sign-in here,
 * a sign-out, a turn that works, or a new end date for the stored login (`loginExpiresAt`: a sign-in made in a terminal).
 * Only a claude.ai subscription login is marked: signing in again does not fix an API key, Bedrock or a custom endpoint. */
export function claudeRefusedLogin() {
  // `ends` is the refused login's end date as the last read saw it; `read: false` until a read after the refusal sees it.
  let last: { ends?: string } | null = null, refused: { ends?: string; read: boolean } | null = null;
  return {
    refuse: () => { refused = { ends: last?.ends, read: last !== null }; },
    renewed: () => { refused = null; },
    /** Whether a fresh read is the refused login, still in place. `ownLogin`: not a managed account or a custom endpoint. */
    stands(read: { authenticated?: boolean; account?: ProviderSnapshot["account"] }, ends: string | undefined, env: NodeJS.ProcessEnv, ownLogin: boolean): boolean {
      if (read.authenticated === false) refused = null;
      if (read.authenticated !== true) return false;
      last = { ends };
      if (refused && !refused.read) refused = { ends, read: true };
      else if (refused && refused.ends !== ends) refused = null;
      return refused !== null && ownLogin && claudeBilling(env, read.account).billing === "subscription";
    },
    /** Terminal's sign-in check: with no end date to compare, nothing tells a new login from the refused one, so it is let go. */
    standsAfterTerminal(status: { authenticated?: boolean; account?: ProviderSnapshot["account"]; signInEndsAt?: string }, env: NodeJS.ProcessEnv, ownLogin: boolean): boolean {
      if (!this.stands(status, status.signInEndsAt, env, ownLogin)) return false;
      if (status.signInEndsAt !== undefined) return true;
      refused = null;
      return false;
    },
  };
}

/** Whether `claude` is signed in, per the CLI's own `auth status`: credential storage varies by
 * platform (Keychain, a JSON file) and presence checks accept stale credentials. Only `loggedIn: false`
 * means signed out. A check that timed out (a Keychain prompt left open) or gave no readable status
 * says nothing, so `authenticated` is left out. */
export function claudeAuthStatus(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
): Promise<{ authenticated?: boolean; account?: ProviderSnapshot["account"]; signInEndsAt?: string }> {
  return new Promise((resolve) => {
    run(cli, ["auth", "status", "--json"], { timeout: 8000, maxBuffer: 65_536, env }, (error, stdout) => {
      if ((error as { killed?: boolean } | null)?.killed) return resolve({});
      try {
        const status: unknown = JSON.parse(stdout);
        const loggedIn = status && typeof status === "object" && "loggedIn" in status ? status.loggedIn : undefined;
        if (loggedIn !== true) return resolve(loggedIn === false ? { authenticated: false } : {});
        const identity = status as { email?: unknown; orgName?: unknown; authMethod?: unknown; loginExpiresAt?: unknown };
        const boundedText = (value: unknown, max: number): string | undefined =>
          typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value)
            ? value.trim() : undefined;
        const candidateEmail = boundedText(identity.email, 254);
        const email = candidateEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail) ? candidateEmail : undefined;
        const organization = boundedText(identity.orgName, 160);
        const account = {
          ...(email ? { email } : {}),
          ...(organization ? { organization } : {}),
          ...(identity.authMethod === "api_key" ? { method: "api-key" as const } : {}),
        };
        // 2.1.332: `loginExpiresAt`, when the stored claude.ai login ends for good, or null.
        const ends = typeof identity.loginExpiresAt === "string" && Number.isFinite(Date.parse(identity.loginExpiresAt)) ? new Date(identity.loginExpiresAt).toISOString() : undefined;
        resolve({ authenticated: true, ...(Object.keys(account).length ? { account } : {}), ...(ends ? { signInEndsAt: ends } : {}) });
      } catch {
        resolve({});
      }
    });
  });
}

export async function claudeSignedIn(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
): Promise<boolean> {
  return (await claudeAuthStatus(cli, env, run)).authenticated === true;
}
