// The GitHub account behind GitHub Copilot: what it may use, its sign-in and its sign-out. Copilot keeps the login itself
// and talks to GitHub itself; no token passes through here.
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { writeFileAtomic } from "../../atomic.ts";
import { readCopilotConfig } from "./home.ts";
import { readCatalogue, type ModelChoice } from "./models.ts";
import { errorText, failureKind, within, type CopilotFailure } from "./sdk.ts";
import { inBareSession } from "./session-options.ts";

type AccountApi = CopilotClient["rpc"]["account"];
type Quotas = Awaited<ReturnType<AccountApi["getQuota"]>>["quotaSnapshots"];
type SignInStep = Awaited<ReturnType<AccountApi["authenticate"]["advance"]>>;

const DETAIL_WAIT_MS = 10_000;
const SIGN_OUT_MS = 30_000;

export interface UsageLimit { label: string; usedPercent: number; resetsAt: string | null }
export type AccountModel = Pick<ModelChoice, "id" | "label" | "levels" | "contextWindow" | "images" | "own">;

/** What a check of the account found. */
export interface AccountReading {
  /** The CLI's own. */
  version: string;
  signedIn: boolean;
  login?: string;
  /** Copilot keeps this login itself, so it can sign it out: not a token, nor the GitHub CLI's login. */
  ownLogin: boolean;
  plan?: string;
  /** The account has no Copilot: whether GitHub lets it sign up for the free plan. */
  noCopilot?: { canSignUp: boolean };
  /** Everything a bot can run on. Left out, with the reason in `unlisted`, when that is not known. */
  models?: { default: string; options: AccountModel[] };
  unlisted?: { failure: CopilotFailure; message: string };
  limits: UsageLimit[];
}

const PLANS: Record<string, string> = {
  free: "Copilot Free",
  individual: "Copilot Pro",
  individual_pro: "Copilot Pro+",
  individual_max: "Copilot Max",
  access_pay_as_you_go: "Copilot Access",
  business: "Copilot Business",
  enterprise: "Copilot Enterprise",
};

/** Copilot also counts completions in an editor, which its CLI never spends. */
const LIMITS = [["premium_interactions", "Monthly"], ["chat", "Monthly chat"]] as const;

function usageLimits(quotas: Quotas, accountReset: string | undefined): UsageLimit[] {
  return LIMITS.flatMap(([id, label]) => {
    const quota = quotas[id];
    // A plan without any of these would show as used up; -1 stands for no limit.
    if (!quota || quota.isUnlimitedEntitlement || quota.entitlementRequests <= 0) return [];
    // Older CLIs put the time of the reading in resetDate.
    const reset = [quota.resetDate, accountReset].find((date) => date !== undefined && Date.parse(date) > Date.now());
    return [{ label, usedPercent: Math.min(100, Math.max(0, 100 - quota.remainingPercentage)), resetsAt: reset ? new Date(reset).toISOString() : null }];
  });
}

const orNothing = <T>(call: Promise<T>) => within(call, DETAIL_WAIT_MS, "").catch(() => undefined);

export async function readAccount(client: CopilotClient, env: NodeJS.ProcessEnv): Promise<AccountReading> {
  const [{ version }, auth] = await Promise.all([client.getStatus(), client.getAuthStatus()]);
  const [{ choices, usual, unlisted }, identity, quota] = await Promise.all([
    readCatalogue(client, env),
    auth.isAuthenticated ? orNothing(client.rpc.account.getCurrentAuth()) : undefined,
    auth.isAuthenticated ? orNothing(client.rpc.account.getQuota({})) : undefined,
  ]);
  const user = identity?.authInfo?.copilotUser;
  const failure = unlisted?.data?.copilot as CopilotFailure | undefined;
  const signedIn = auth.isAuthenticated && failure !== "signed_out";
  const noCopilot = failure !== undefined && user?.chat_enabled === false;
  // Without an account, or with one that has no Copilot, the person's own models are all there is.
  const known = failure === undefined || (choices.length > 0 && (!signedIn || noCopilot));
  const plan = Object.hasOwn(PLANS, user?.copilot_plan ?? "") ? PLANS[user!.copilot_plan!] : undefined;
  return {
    version, signedIn, ownLogin: signedIn && auth.authType === "user",
    ...(signedIn && auth.login?.trim() ? { login: auth.login.trim() } : {}),
    ...(signedIn && plan ? { plan } : {}),
    ...(signedIn && noCopilot ? { noCopilot: { canSignUp: user?.can_signup_for_limited === true } } : {}),
    ...(known
      ? { models: { default: usual.id, options: choices.map(({ id, label, levels, contextWindow, images, own }) => ({ id, label, levels, contextWindow, images, own })) } }
      : { unlisted: { failure, message: unlisted!.message } }),
    limits: quota ? usageLimits(quota.quotaSnapshots, user?.quota_reset_date_utc ?? user?.quota_reset_date) : [],
  };
}

/** Why a sign-in did not finish, beside what can go wrong with the CLI itself. */
export type SignInFailure = "declined" | "expired" | "not_saved" | "company" | "unreachable" | "bad_settings" | "not_selected" | "failed";

export class SignInError extends Error {
  readonly failure: SignInFailure;
  /** `message` is Copilot's own, for a log. */
  constructor(failure: SignInFailure, message: string) {
    super(message);
    this.failure = failure;
  }
}

/** Most failures come as `other`: only Copilot's words tell them apart. */
function failureOf({ reason, message }: Extract<SignInStep, { kind: "failed" }>): SignInFailure {
  if (reason === "storage-declined") return "not_saved";
  if (reason === "tenant-denied") return "company";
  if (/access_denied|request was denied/i.test(message)) return "declined";
  if (/expired/i.test(message)) return "expired";
  if (failureKind(message) === "bad_settings") return "bad_settings";
  return reason === "github-verification-unavailable" || /error sending request|request failed/i.test(message) ? "unreachable" : "failed";
}

/** The company address the person signs in at: beside github.com Copilot takes only `<company>.ghe.com`. */
export function companyHost(env: NodeJS.ProcessEnv): string | undefined {
  const host = (env.COPILOT_GH_HOST ?? env.GH_HOST)?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  return host && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/.test(host) ? host : undefined;
}

export interface SignInOptions {
  client: CopilotClient;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Whether Copilot may keep the login in its own file where the computer has no keychain. */
  keepInFile: boolean;
  /** GitHub's page and the code to enter there. */
  show(page: string, code: string): void;
}

export async function signIn({ client, env, cwd, keepInFile, show }: SignInOptions): Promise<void> {
  const { account } = client.rpc;
  const before = await client.getAuthStatus().catch(() => null);
  const host = companyHost(env);
  const { flowId } = await account.authenticate.begin(host ? { kind: "gitHubEnterpriseCloud", host, method: "device-code" } : { kind: "gitHub", method: "device-code" });
  let step = await account.authenticate.advance({ flowId });
  while (step.kind !== "completed") {
    if (step.kind === "failed") throw new SignInError(failureOf(step), step.message);
    if (step.kind === "open-url") throw new SignInError("failed", "GitHub Copilot asked for a browser on this computer.");
    if (step.kind === "device-code") show(step.verificationUri, step.userCode);
    step = await account.authenticate.advance({ flowId, ...(step.kind === "plaintext-consent-required" ? { allowPlaintext: keepInFile } : {}) });
  }
  // Copilot stays on the login it already kept until another one is chosen, which takes a session.
  if (before && before.authType !== "user") return;
  const { accountId } = step.account;
  await inBareSession(client, cwd, () => {}, (session) => session.rpc.account.setActive({ accountId }))
    .catch((error: unknown) => { throw new SignInError("not_selected", errorText(error)); });
}

/** Takes the logins out of Copilot's own file, `config.json`, and leaves the rest of it as it is. */
function forgetSavedLogins(env: NodeJS.ProcessEnv): void {
  const config = readCopilotConfig(env);
  if (!config) return;
  const { authTokens: _tokens, loggedInUsers: _users, lastLoggedInUser: _last, ...rest } = config.values;
  writeFileAtomic(config.path, `${config.comments}${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
}

/** Signs out every login Copilot keeps itself; a token, or the GitHub CLI's login, is not its to forget. */
export async function signOut(client: CopilotClient, env: NodeJS.ProcessEnv): Promise<void> {
  while ((await client.getAuthStatus()).authType === "user") {
    try {
      if (!await within(client.rpc.account.logoutCurrent(), SIGN_OUT_MS, "GitHub Copilot did not sign out in time.")) return;
    } catch (error) {
      // Copilot asks the keychain to forget even a login it had to keep in its own file, and stops there without one.
      if (/keychain|keyring/i.test(errorText(error))) return forgetSavedLogins(env);
      throw error;
    }
  }
}
