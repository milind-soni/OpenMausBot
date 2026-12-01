import { readFileSync, statSync } from "node:fs";

import { antigravityAccount, storedAntigravitySignIn } from "./antigravity-account.ts";

const BLOCKED_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

export const ANTIGRAVITY_GMAIL_REFUSAL =
  "Google's Antigravity terms do not allow third-party apps to use the service, so personal @gmail.com or @googlemail.com accounts cannot be connected here. This sign-in was not kept. Use a Gemini API key instead. See https://antigravity.google/terms and https://antigravity.google/docs/faq.";

export const ANTIGRAVITY_UNKNOWN_ACCOUNT_REFUSAL =
  "OpenMausBot could not confirm which Google account signed in, so this sign-in was not kept. Try again, or use a Gemini API key instead. See https://antigravity.google/terms and https://antigravity.google/docs/faq.";

export function antigravitySignInRefusal(email: string | undefined): string | null {
  const normalized = email?.trim().toLowerCase() ?? "";
  const at = normalized.lastIndexOf("@");
  const domain = at > 0 ? normalized.slice(at + 1) : "";
  if (!domain) return ANTIGRAVITY_UNKNOWN_ACCOUNT_REFUSAL;
  return BLOCKED_DOMAINS.has(domain) ? ANTIGRAVITY_GMAIL_REFUSAL : null;
}

/** Whether a sign-in file holds a Google sign-in this app can read, in either runtime's shape. */
export function hasStoredSignIn(tokenPath: string): boolean {
  try {
    const info = statSync(tokenPath);
    if (!info.isFile() || info.size > 1024 * 1024) return false;
    return storedAntigravitySignIn(JSON.parse(readFileSync(tokenPath, "utf8")));
  } catch {
    return false;
  }
}

/** The signed-in account's email decides whether its new sign-in stays. A refusal removes it first, so no model
 * request or usage lookup runs on an account this app may not use. */
export async function verifyAntigravitySignIn(input: {
  tokenPath: string;
  remove: () => Promise<void>;
  account?: (tokenPath: string) => Promise<{ email: string } | undefined>;
}): Promise<string | null> {
  const account = await (input.account ?? antigravityAccount)(input.tokenPath).catch(() => undefined);
  const refusal = antigravitySignInRefusal(account?.email);
  if (refusal) await input.remove().catch(() => undefined);
  return refusal;
}
