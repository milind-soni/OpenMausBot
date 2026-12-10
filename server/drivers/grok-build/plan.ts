// Whether a Grok Build key's account has a plan that runs apps like MausBot. Grok Build's servers refuse a Free account
// (one a SuperGrok subscription includes, too) for every app through `@cursor/sdk`, so it is asked of the account's own
// identity route before a turn shows it, and learned again from any model list or turn that says so.
import { createHash } from "node:crypto";
import { GrokBuildAccountError, readGrokBuildEmail, type AccountFetch } from "./account.ts";

export type PlanVerdict = "paid" | "required" | "rejected" | "unknown";

export const PAID_PLAN_PRICING_URL = "https://grok.com/pricing";

/** The reference wording, by how the account was given: a sign-in, or a key set on the server. */
export function paidPlanMessage(method: "login" | "api-key"): string {
  return method === "api-key"
    ? "Grok Build needs a paid plan. Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account."
    : "Grok Build needs a paid plan. Upgrade this account or sign in with a different one.";
}

/** An answer stands this long; a plan bought or changed shows on the next read after it. */
const VERDICT_MS = 5 * 60_000;

interface Held { key: string; verdict: Exclude<PlanVerdict, "unknown">; email?: string; at: number }

export class PlanVerdicts {
  private readonly held = new Map<string, Held>();
  private readonly fetchImpl: AccountFetch | undefined;
  private readonly now: () => number;

  constructor(options: { fetch?: AccountFetch; now?: () => number } = {}) {
    this.fetchImpl = options.fetch;
    this.now = options.now ?? Date.now;
  }

  private static keyOf(apiKey: string): string {
    return createHash("sha256").update(apiKey).digest("hex");
  }

  /** What the account answers, read again once the last answer is old or `fresh` asks; never the key itself. */
  async check(instanceId: string, apiKey: string, fresh = false): Promise<{ verdict: PlanVerdict; email?: string }> {
    const key = PlanVerdicts.keyOf(apiKey);
    const held = this.held.get(instanceId);
    if (!fresh && held?.key === key && this.now() - held.at < VERDICT_MS) return { verdict: held.verdict, ...(held.email ? { email: held.email } : {}) };
    try {
      const email = await readGrokBuildEmail(apiKey, this.fetchImpl);
      this.held.set(instanceId, { key, verdict: "paid", ...(email ? { email } : {}), at: this.now() });
      return { verdict: "paid", ...(email ? { email } : {}) };
    } catch (error) {
      const verdict = error instanceof GrokBuildAccountError
        ? error.planRequired ? "required" : error.signedOut ? "rejected" : null
        : null;
      if (!verdict) return { verdict: "unknown" };
      this.held.set(instanceId, { key, verdict, at: this.now() });
      return { verdict };
    }
  }

  /** A model list or turn said it: held without asking again. */
  note(instanceId: string, apiKey: string, verdict: Exclude<PlanVerdict, "unknown">): void {
    const held = this.held.get(instanceId);
    const key = PlanVerdicts.keyOf(apiKey);
    this.held.set(instanceId, { key, verdict, ...(held?.key === key && held.email ? { email: held.email } : {}), at: this.now() });
  }

  forget(instanceId?: string): void {
    if (instanceId === undefined) this.held.clear();
    else this.held.delete(instanceId);
  }
}
