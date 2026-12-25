// What `claude auth status --json` says about the account a Claude instance runs on.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ProviderSnapshot } from "../contracts.ts";
import { execCli } from "../procs.ts";
import { claudeBilling } from "./claude-billing.ts";
import { resolveClaudeConfigDir } from "./claude-hooks.ts";

export const CLAUDE_LOGIN_REFUSED = "Claude's sign-in has expired. Sign in again in Settings → AI.";

export const personalLogin = Symbol("claude-personal-login");

/** A mark of the login stored in the CLI's own file (Linux, Windows; macOS keeps it in the Keychain): it changes when a
 * login replaces it or the CLI refreshes it. Undefined where no such file holds one. */
function storedLogin(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const file = join(resolveClaudeConfigDir(undefined, env), ".credentials.json");
    const stats = statSync(file);
    if (!stats.isFile() || stats.size > 65_536) return undefined;
    const login = (JSON.parse(readFileSync(file, "utf8")) as { claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown } }).claudeAiOauth;
    return login?.accessToken ? createHash("sha256").update(JSON.stringify([login.accessToken, login.refreshToken])).digest("hex") : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the login `auth status` reports is one Anthropic refused. The mark ends with a sign-in here, a turn that
 * works, or a status read that shows another login: another end date, address or stored login, or none at all. */
export function claudeRefusedLogin() {
  let last: { ends?: string; email?: string; stored?: string } | undefined;
  let refused = false, signedOut = false, readEnv: NodeJS.ProcessEnv | undefined;
  return {
    /** A turn was refused. With no login to refuse (status had already said signed out) the next one reported is new. */
    refuse: () => {
      if (signedOut) return;
      refused = true;
      if (readEnv) last = { ...last, stored: storedLogin(readEnv) };
    },
    renewed: () => { refused = signedOut = false; last = undefined; },
    pending: () => refused,
    stands(read: { authenticated?: boolean; account?: ProviderSnapshot["account"] }, ends: string | undefined, env: NodeJS.ProcessEnv, ownLogin: boolean): boolean {
      if (!ownLogin || claudeBilling(env, read.account).billing !== "subscription") return false;
      if (read.authenticated === false) { this.renewed(); signedOut = true; }
      if (read.authenticated !== true) return false;
      signedOut = false;
      readEnv = env;
      const stored = storedLogin(env), email = read.account?.email?.trim().toLowerCase();
      if ((ends && last?.ends && last.ends !== ends) || (email && last?.email && last.email !== email)
        || (stored && last && last.stored !== stored)) this.renewed();
      last = { ends: ends ?? last?.ends, email: email || last?.email, stored: stored ?? last?.stored };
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
