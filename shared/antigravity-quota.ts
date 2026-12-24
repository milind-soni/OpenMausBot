export type AntigravityQuotaFamily = "gemini" | "gemini-argon" | "gemini-carbon" | "shared";

export const ANTIGRAVITY_ALLOWANCE_NAMES: Record<AntigravityQuotaFamily, string> = {
  gemini: "Gemini Models",
  "gemini-argon": "Gemini Argon models",
  "gemini-carbon": "Gemini Carbon models",
  shared: "Claude and GPT models",
};

/** Which of an Antigravity account's separately metered allowances `model` draws on. */
export function antigravityQuotaFamily(model: string): AntigravityQuotaFamily {
  if (!/^gemini-/iu.test(model)) return "shared";
  return /(?:^|-)argon(?:-|$)/iu.test(model) ? "gemini-argon" : /(?:^|-)carbon(?:-|$)/iu.test(model) ? "gemini-carbon" : "gemini";
}

/** The allowance `model` draws on, so a limit notice or meter names the model group rather than the whole account. */
export function antigravityAllowanceLabel(model: string | undefined): string | undefined {
  return model ? ANTIGRAVITY_ALLOWANCE_NAMES[antigravityQuotaFamily(model)] : undefined;
}
