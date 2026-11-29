import { z } from "zod";

/** Settings → You and your bots → Limits: where a Claude engine summarizes a long conversation, in tokens. Claude Code
 * takes a window from 100K to 1M only; unset keeps the engine's default. */
export const MIN_CLAUDE_AUTOCOMPACT_TOKENS = 100_000;
export const MAX_CLAUDE_AUTOCOMPACT_TOKENS = 1_000_000;
/** The stored value; null in a config patch clears it. */
export const claudeAutoCompactTokensSchema = z.number().int().min(MIN_CLAUDE_AUTOCOMPACT_TOKENS).max(MAX_CLAUDE_AUTOCOMPACT_TOKENS).nullable();

/** Digits in groups, as a locale writes them: "300,000", "300.000", "300 000", "3,00,000". The last group has three
 * digits, so a decimal such as "300000.5" never reads as a whole number. */
const GROUPED_DIGITS = /^\d{1,3}(?:[,.\s]\d{2,3})*[,.\s]\d{3}$/;

/** A whole number of tokens ("300000", or grouped as above) in range, null for an empty field (the default), undefined
 * when invalid. */
export function parseClaudeAutoCompactTokens(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  const digits = /^\d+$/.test(text) ? text : GROUPED_DIGITS.test(text) ? text.replace(/[,.\s]/g, "") : "";
  const tokens = digits ? Number(digits) : NaN;
  return tokens >= MIN_CLAUDE_AUTOCOMPACT_TOKENS && tokens <= MAX_CLAUDE_AUTOCOMPACT_TOKENS ? tokens : undefined;
}
