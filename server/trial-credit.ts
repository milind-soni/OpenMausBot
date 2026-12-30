import { TRIAL_CREDIT_REFUSED, type TrialCreditRefusal } from "../shared/trial-credit.ts";

export { TRIAL_CREDIT_REFUSED } from "../shared/trial-credit.ts";
export type TrialCreditEnd = "used_up" | "ended";
export const trialCreditEnds = (refusal: TrialCreditRefusal): refusal is TrialCreditEnd => refusal === "used_up" || refusal === "ended";

export const TRIAL_CREDIT_OWN_AI = "Your own AI is connected on My Cloud, so bots use it instead of the trial Claude credit.";
export const TRIAL_KEY_HELD = "Saved on My Cloud. Your bots use this key once the trial's Claude credit runs out.";

const RELAY_CODES = "trial_credit_used_up|trial_credit_ended|trial_credit_too_low|plan_credit_used_up|plan_credit_unavailable|plan_credit_too_low|invalid_api_key";
const RELAY_CODE = new RegExp(`"code"\\s*:\\s*"(${RELAY_CODES})"|\\((${RELAY_CODES})\\)$`);

const relayCode = (text: string): string | undefined => {
  const match = RELAY_CODE.exec(text);
  return match?.[1] ?? match?.[2];
};

/** Only the relay's own codes end or pause the credit; a 401/402/403 without one (a proxy's page) is an ordinary failed call. */
export function trialCreditRefusal(status: number, body = ""): TrialCreditRefusal | null {
  if (status === 429) return "paused";
  const code = relayCode(body);
  if (status === 402 && (code === "trial_credit_used_up" || code === "plan_credit_used_up")) return "used_up";
  if ((status === 402 && (code === "trial_credit_ended" || code === "plan_credit_unavailable")) || (status === 401 && code === "invalid_api_key")) return "ended";
  if (status === 400 && (code === "trial_credit_too_low" || code === "plan_credit_too_low")) return "too_low";
  return null;
}

/** A plan's credit comes back on the same token (its next paid period, an upgrade, a teammate joining), which a trial's never does. */
export const creditComesBack = (refusal: string): boolean => relayCode(refusal)?.startsWith("plan_credit_") === true;

const HTTP_FAILURE = /^upstream HTTP (\d{3})(?::\s?([\s\S]*))?$/;
export function trialCreditFailure(message: string): TrialCreditRefusal | null {
  const match = HTTP_FAILURE.exec(message);
  return match ? trialCreditRefusal(Number(match[1]), match[2] ?? "") : null;
}

/** The words a person reads. A plan's refusal keeps the relay's own: only it knows the amount and the renewal date. */
export const creditRefusalWords = (reason: TrialCreditRefusal, message: string): string =>
  creditComesBack(message) ? (HTTP_FAILURE.exec(message)?.[2] ?? message).replace(RELAY_CODE, "").trim() : TRIAL_CREDIT_REFUSED[reason];
