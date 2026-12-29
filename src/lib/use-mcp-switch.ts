import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { mcpPickerApply, type McpBotSelection, type McpPickerAction, type McpPickerServer } from "../../shared/mcp-bot-access";
import { api, type BotAnnouncement } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

import { loadMcpServers } from "./mcp-servers";

interface Click { botId: string; action: McpPickerAction }

let waiting: readonly Click[] = [];
let sending = Promise.resolve();
const listeners = new Set<() => void>();
const snapshot = () => waiting;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const setWaiting = (next: readonly Click[]) => {
  waiting = next;
  for (const listener of listeners) listener();
};

export interface McpSwitching {
  /** Saves one click on a bot's server switch. Clicks go to the server one after another, so none is lost to the one before it. */
  send: (botId: string, action: McpPickerAction) => void;
  /** The bot as the switches show it: the clicks that are still being saved count already. */
  shown: <T extends McpBotSelection & { id: string }>(bot: T, servers: readonly McpPickerServer[]) => T;
  error: string | null;
}

export function useMcpSwitch(): McpSwitching {
  const dispatch = useStoreDispatch();
  const clicks = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  const send = useCallback((botId: string, action: McpPickerAction) => {
    const click: Click = { botId, action };
    setError(null);
    setWaiting([...waiting, click]);
    sending = sending.then(async () => {
      try {
        const saved = await api<{ bot: BotAnnouncement }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", body: JSON.stringify({ mcpSwitch: action }) });
        dispatch({ type: "botPatched", bot: saved.bot });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (open.current) setError(message);
        else dispatch({ type: "error", message });
      }
      setWaiting(waiting.filter((other) => other !== click));
      void loadMcpServers(true);
    });
  }, [dispatch]);

  const shown = <T extends McpBotSelection & { id: string }>(bot: T, servers: readonly McpPickerServer[]): T =>
    clicks.filter((click) => click.botId === bot.id).reduce((now, { action }) => ({ ...now, ...mcpPickerApply(now, servers, action) }), bot);

  return { send, shown, error };
}
