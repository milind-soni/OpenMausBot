import { api } from "./api";
import type { Bot } from "./store";

export type ImportAgent =
  | "claude"
  | "codex"
  | "pi"
  | "antigravity"
  | "muse"
  | "deepseek"
  | "grok"
  | "hermes"
  | "opencode"
  | "opencode2"
  | "openclaw"
  | (string & {});

/** Creates the conversation from an imported terminal session and selects it, without blocking the dispatcher. */
export function runImportAgentSession(
  action: { botId: string; agent: ImportAgent; sessionId: string; onCreated?: () => void; onError?: (message: string) => void },
  deps: { onBot: (bot: Bot) => void; onSelect: (botId: string) => void; showError: (error: unknown) => void },
): void {
  void api<{ bot: Bot }>(`/api/bots/${action.botId}/agent-sessions/import`, {
    method: "POST",
    body: JSON.stringify({ agent: action.agent, sessionId: action.sessionId }),
  }).then((result) => {
    action.onCreated?.();
    if (!result?.bot) return;
    deps.onBot(result.bot);
    deps.onSelect(action.botId);
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (action.onError) action.onError(message); else deps.showError(error);
  });
}
