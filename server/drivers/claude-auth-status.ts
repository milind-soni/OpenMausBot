// What `claude auth status --json` says about the account a Claude instance runs on.
import type { ProviderSnapshot } from "../contracts.ts";
import { execCli } from "../procs.ts";
import { claudeBilling } from "./claude-billing.ts";

export const CLAUDE_LOGIN_REFUSED = "Claude's sign-in has expired. Sign in again in Settings → AI.";

export const personalLogin = Symbol("claude-personal-login");

export function claudeRefusedLogin() {
  let last: { ends?: string; email?: string } | undefined;
  let refused = false;
  return {
    refuse: () => { refused = true; },
    renewed: () => { refused = false; last = undefined; },
    pending: () => refused,
    stands(read: { authenticated?: boolean; account?: ProviderSnapshot["account"] }, ends: string | undefined, env: NodeJS.ProcessEnv, ownLogin: boolean): boolean {
      if (!ownLogin || claudeBilling(env, read.account).billing !== "subscription") return false;
      if (read.authenticated === false) this.renewed();
      if (read.authenticated !== true) return false;
      const email = read.account?.email?.trim().toLowerCase();
      if ((ends && last?.ends && last.ends !== ends) || (email && last?.email && last.email !== email)) this.renewed();
      last = { ends: ends ?? last?.ends, email: email || last?.email };
      return refused;
    },
    standsAfterTerminal(status: { authenticated?: boolean; account?: ProviderSnapshot["account"]; signInEndsAt?: string }, env: NodeJS.ProcessEnv, ownLogin: boolean): boolean {
      return this.stands(status, status.signInEndsAt, env, ownLogin);
    },
  };
}

export function claudeLogins() {
  const logins = new Map<string, ReturnType<typeof claudeRefusedLogin>>();
  return (scope: string) => {
    let login = logins.get(scope);
    if (!login) {
      login = claudeRefusedLogin();
      logins.set(scope, login);
    }
    return login;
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
