import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type Dispatch } from "react";

import { mcpPickerApply, type McpBotSelection, type McpPickerAction, type McpPickerServer } from "../../shared/mcp-bot-access";
import { api, type Action, type BotAnnouncement } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

import { loadMcpServers } from "./mcp-servers";
import { onMcpClicks, queueMcpClick, unsavedMcpClicks } from "./mcp-switch-queue";
import { plainErrorLine } from "./plain-error";

export interface McpSwitching {
  /** Saves one click on a bot's server switch, after the clicks before it. */
  send: (botId: string, action: McpPickerAction) => void;
  /** The bot as the switches show it: the clicks that are still being saved count already. */
  shown: <T extends McpBotSelection & { id: string }>(bot: T, servers: readonly McpPickerServer[]) => T;
  error: string | null;
}

const SAVE_TIMEOUT_MS = 30_000;

/** Rejects with the server's words when it refuses the click. */
export const saveMcpSwitch = (dispatch: Dispatch<Action>, botId: string, action: McpPickerAction): Promise<void> =>
  queueMcpClick({ botId, action }, async () => {
    try {
      const saved = await api<{ bot: BotAnnouncement }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", body: JSON.stringify({ mcpSwitch: action }), timeoutMs: SAVE_TIMEOUT_MS });
      dispatch({ type: "botPatched", bot: saved.bot });
    } finally {
      void loadMcpServers(true);
    }
  });

export function useMcpSwitch(): McpSwitching {
  const dispatch = useStoreDispatch();
  const clicks = useSyncExternalStore(onMcpClicks, unsavedMcpClicks, unsavedMcpClicks);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  const send = useCallback((botId: string, action: McpPickerAction) => {
    setError(null);
    saveMcpSwitch(dispatch, botId, action).catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (open.current) setError(plainErrorLine(message) ?? message);
      else dispatch({ type: "error", message });
    });
  }, [dispatch]);

  const shown = <T extends McpBotSelection & { id: string }>(bot: T, servers: readonly McpPickerServer[]): T =>
    clicks.filter((click) => click.botId === bot.id).reduce((now, { action }) => ({ ...now, ...mcpPickerApply(now, servers, action) }), bot);

  return { send, shown, error };
}
