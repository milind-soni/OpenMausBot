import type { ClaudeQueryOptions } from "./claude-sdk.ts";

export const BACKGROUND_CALL_TIMEOUT_MS = 60_000;

/** No extended thinking and none of the person's hooks. Claude CLI 2.1.303: only this setting keeps Haiku 5.5 from thinking;
 * MAX_THINKING_TOKENS=0 still left it thinking on about half the calls, and any effort turns thinking back on. */
export const BACKGROUND_SETTINGS = { alwaysThinkingEnabled: false, disableAllHooks: true } as const;

/** The whole system prompt of a background call. Each caller's prompt carries its own instructions, so Claude Code's
 * default prompt (an agent with tools, about 2,500 tokens) would only be paid for and never used. */
export const BACKGROUND_SYSTEM_PROMPT = "You complete one text task for an app. Follow the request exactly and reply with only what it asks for.";

type BackgroundFlag = "--tools" | "--no-session-persistence" | "--strict-mcp-config" | "--setting-sources";

/** Isolated like a turn (no MCP servers, user or local settings), with no built-in tools and nothing kept on disk, each
 * only where the installed CLI accepts its flag. */
export function backgroundCallOptions(input: {
  model: string;
  supports: (flag: BackgroundFlag) => boolean;
  /** False while OMB_CLAUDE_INHERIT_USER_CONFIG asks for the person's own setup. */
  isolated: boolean;
}): ClaudeQueryOptions {
  return {
    model: input.model,
    settings: { ...BACKGROUND_SETTINGS },
    systemPrompt: BACKGROUND_SYSTEM_PROMPT,
    ...(input.supports("--tools") ? { tools: [] } : {}),
    ...(input.supports("--no-session-persistence") ? { persistSession: false } : {}),
    ...(input.isolated && input.supports("--strict-mcp-config") ? { strictMcpConfig: true } : {}),
    ...(input.isolated && input.supports("--setting-sources") ? { settingSources: ["project"] as ClaudeQueryOptions["settingSources"] } : {}),
  };
}

/**
 * Whether a background call leaves the person's own Claude setup out. Security: the call runs outside the bot box with
 * the server's HOME, where a boxed bot can write ~/.claude/settings.json, and a call that loads it runs its apiKeyHelper
 * and hooks (seen with Claude Code 2.1.321; server/drivers/planted-home-config.test.ts). So on a self-hosted server whose
 * box is on, or required (BotBox.hardensServerReads), it is always isolated, whatever OMB_CLAUDE_INHERIT_USER_CONFIG says.
 */
export function backgroundIsolated(inheritsUserConfig: boolean, boxOn: boolean): boolean {
  return !inheritsUserConfig || boxOn;
}
