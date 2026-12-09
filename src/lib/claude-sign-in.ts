import { intlLocale, t } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";

/** How this viewer signs a Claude account in: in a terminal on the computer itself, or through the page's own two steps. */
export type ClaudeSignInWay = "terminal" | "in-app";

export function claudeSignInWay(value: unknown): ClaudeSignInWay {
  return value === "terminal" ? "terminal" : "in-app";
}

export const CLAUDE_RENEWAL_DAYS = 7;
/** How often, and for how long, the app looks for an account signed in through Terminal. */
export const CLAUDE_TERMINAL_POLL_MS = 3_000;
export const CLAUDE_TERMINAL_WAIT_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_SIGN_IN_COMMAND = "claude auth login";

type ClaudeAccount = NonNullable<InstanceInfo["snapshot"]["account"]>;

/** A Claude plan account a person signs in to themselves: not an API-key, endpoint or company-managed one. */
export function claudePlanAccount(instance: Pick<InstanceInfo, "driverKind" | "access" | "readOnly" | "ownSignIn" | "managed">): boolean {
  return instance.driverKind === "claudeAgent" && instance.access !== "api" && instance.access !== "custom"
    && !instance.managed && (!instance.readOnly || instance.ownSignIn === true);
}

/** A person's own sign-in on a Team Cloud is always made through the page. */
export function claudeWayFor(instance: Pick<InstanceInfo, "ownSignIn">, way: ClaudeSignInWay): ClaudeSignInWay {
  return instance.ownSignIn ? "in-app" : way;
}

/** Whether this viewer is offered Claude's sign-in for `instance`: Terminal at the computer itself, else the two steps
 * when the server offers them. */
export function claudeSignInOffered(instance: InstanceInfo, way: ClaudeSignInWay): boolean {
  return claudePlanAccount(instance) && (claudeWayFor(instance, way) === "terminal" || instance.authentication?.method === "paste-code");
}

/** An added account signs in to its own folder, which only its own command reaches; the app's own copy of Claude Code
 * is not on a terminal's PATH, so only the full command reaches it. */
export function claudeSignInCommand(instance: Pick<InstanceInfo, "claudeAccount" | "install">): string | null {
  const account = instance.claudeAccount;
  if (account && !account.isDefault && account.configDir) return account.signInCommand;
  return instance.install?.appCopy ? account?.signInCommand ?? null : DEFAULT_SIGN_IN_COMMAND;
}

/** "Claude Max" from the CLI's "max"; nothing when it names no plan. */
export function claudePlanName(plan: string | undefined): string | undefined {
  const name = plan?.trim().replace(/^claude\s+/i, "");
  return name ? `Claude ${name.charAt(0).toUpperCase()}${name.slice(1)}` : undefined;
}

/** Whole days until `signInEndsAt`, rounded up; zero or less once it has passed; null when unknown or unreadable. */
export function claudeSignInDaysLeft(signInEndsAt: string | undefined, now: number): number | null {
  const end = signInEndsAt ? Date.parse(signInEndsAt) : Number.NaN;
  return Number.isFinite(end) ? Math.ceil((end - now) / DAY_MS) || 0 : null;
}

/** Days left when the sign-in ends within {@link CLAUDE_RENEWAL_DAYS} or already has; null when no renewal is due. */
export function claudeRenewalDue(account: ClaudeAccount | undefined, now: number): number | null {
  if (!account || account.method === "api-key" || account.method === "token") return null;
  const days = claudeSignInDaysLeft(account.signInEndsAt, now);
  return days !== null && days <= CLAUDE_RENEWAL_DAYS ? days : null;
}

export function claudeRenewalText(days: number): string {
  if (days <= 0) return t("claudeSignIn.renewal.ended");
  return days === 1 ? t("claudeSignIn.renewal.days.one") : t("claudeSignIn.renewal.days", { count: days });
}

/** "Signed in as a@example.com · Claude Max". */
export function claudeSignedInText(account: ClaudeAccount | undefined): string {
  if (account?.method === "api-key") return t("accounts.apiKey");
  const who = account?.email ? t("claudeSignIn.signedInAs", { email: account.email }) : t("accounts.signedIn");
  const plan = claudePlanName(account?.plan);
  return plan ? `${who} · ${plan}` : who;
}

export function claudeSignInEndsText(signInEndsAt: string | undefined): string | null {
  const end = signInEndsAt ? Date.parse(signInEndsAt) : Number.NaN;
  if (!Number.isFinite(end)) return null;
  return t("claudeSignIn.endsAround", { date: new Date(end).toLocaleDateString(intlLocale(), { month: "short", day: "numeric" }) });
}

/** While a Terminal sign-in runs: asks only whether Claude's CLI is signed in yet (never re-reading every engine), then
 * reads the engines once. Stops after {@link CLAUDE_TERMINAL_WAIT_MS}; returns the stop. */
export function watchTerminalSignIn(
  instanceId: string,
  read: (path: string) => Promise<{ signedIn?: boolean }>,
  signedIn: () => Promise<unknown>,
  gaveUp: () => void,
): () => void {
  let stopped = false;
  let timer: number | undefined;
  const until = Date.now() + CLAUDE_TERMINAL_WAIT_MS;
  const check = () => {
    if (stopped) return;
    if (Date.now() > until) return gaveUp();
    void read(`/api/instances/${encodeURIComponent(instanceId)}/auth/terminal`)
      .then((answer) => answer.signedIn === true ? signedIn().then(() => true) : false, () => false)
      .then((done) => { if (!stopped && !done) timer = window.setTimeout(check, CLAUDE_TERMINAL_POLL_MS); });
  };
  timer = window.setTimeout(check, CLAUDE_TERMINAL_POLL_MS);
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}
