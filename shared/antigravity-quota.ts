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

/** Whether an Antigravity usage-meter group name belongs to `family`. */
export function antigravityMeterMatchesFamily(meter: string, family: AntigravityQuotaFamily): boolean {
  const lower = meter.trim().toLowerCase();
  if (!lower) return false;
  if (lower === ANTIGRAVITY_ALLOWANCE_NAMES[family].toLowerCase()) return true;
  if (family === "gemini-argon") return /\bgemini\b/.test(lower) && /\bargon\b/.test(lower);
  if (family === "gemini-carbon") return /\bgemini\b/.test(lower) && /\bcarbon\b/.test(lower);
  if (family === "gemini") return /\bgemini\b/.test(lower) && !/\b(?:argon|carbon)\b/.test(lower);
  return /\b(?:claude|gpt|other)\b/.test(lower) && !/\bgemini\b/.test(lower);
}
