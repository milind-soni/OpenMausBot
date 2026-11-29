import { z } from "zod";

/** Settings → You and your bots → Limits: where a Claude engine summarizes a long conversation, in tokens. Claude Code
 * takes a window from 100K to 1M only; unset keeps the engine's default. */
export const MIN_CLAUDE_AUTOCOMPACT_TOKENS = 100_000;
export const MAX_CLAUDE_AUTOCOMPACT_TOKENS = 1_000_000;
/** The stored value; null in a config patch clears it. */
export const claudeAutoCompactTokensSchema = z.number().int().min(MIN_CLAUDE_AUTOCOMPACT_TOKENS).max(MAX_CLAUDE_AUTOCOMPACT_TOKENS).nullable();

/** A whole number of tokens ("300000" or "300,000") in range, null for an empty field (the default), undefined when invalid. */
export function parseClaudeAutoCompactTokens(value: string): number | null | undefined {
  const text = value.trim().replace(/[,\s]/g, "");
  if (!text) return null;
  const tokens = /^\d+$/.test(text) ? Number(text) : NaN;
  return tokens >= MIN_CLAUDE_AUTOCOMPACT_TOKENS && tokens <= MAX_CLAUDE_AUTOCOMPACT_TOKENS ? tokens : undefined;
}
