import { MAX_CLAUDE_AUTOCOMPACT_TOKENS, MIN_CLAUDE_AUTOCOMPACT_TOKENS } from "../../shared/claude-autocompact.ts";
import { modelContextWindow } from "../model-context-window.ts";

/** OMB_CLAUDE_AUTOCOMPACT: a token count, "auto" (the CLI's own window) or "off"; unset or unreadable, the Settings → Limits
 * window (`setting`, capped at the model's context window), else 1M for the "Claude Opus 5.5 (1M)" pick (also as a gateway
 * names it, after a slash or provider dot), else 200K. The CLI rejects a window outside 100k-1M as an argument error, so a configured value is clamped. */
export function autoCompactWindow(env: NodeJS.ProcessEnv, model?: string | null, setting?: number | null): string | null {
  const raw = (env.OMB_CLAUDE_AUTOCOMPACT ?? "").trim().toLowerCase();
  if (raw === "off") return null;
  if (raw === "auto") return "auto";
  // Settings → Limits applies when the engine sets no window of its own; a window past the model's context never fires.
  const envTokens = raw ? Number(raw) : NaN;
  if (setting && !(Number.isFinite(envTokens) && envTokens > 0)) return String(Math.max(MIN_CLAUDE_AUTOCOMPACT_TOKENS, Math.min(setting, modelContextWindow(model ?? undefined) ?? MAX_CLAUDE_AUTOCOMPACT_TOKENS, MAX_CLAUDE_AUTOCOMPACT_TOKENS)));
  const fallback = model && OPUS_1M_PICK.test(model.toLowerCase()) ? 1_000_000 : DEFAULT_AUTOCOMPACT_TOKENS, parsed = raw ? Number(raw) : fallback;
  if (!Number.isFinite(parsed) || parsed <= 0) return String(fallback);
  return String(Math.min(1_000_000, Math.max(100_000, Math.floor(parsed))));
}

const DEFAULT_AUTOCOMPACT_TOKENS = 200_000, OPUS_1M_PICK = /(?:^|[/.])claude-opus-5-5\[1m\]$/;
