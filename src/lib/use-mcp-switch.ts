import { useState } from "react";

import type { McpPickerAction } from "../../shared/mcp-bot-access";
import { api, type BotAnnouncement } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

import { loadMcpServers } from "./mcp-servers";

/** A tick on the bot's own page. The server works out the lists from what is saved now, so a page that read an older state
 * cannot overwrite a newer one, and one tick is sent at a time. */
export function useMcpSwitch(botId: string): { busy: boolean; error: string | null; send: (action: McpPickerAction) => Promise<void> } {
  const dispatch = useStoreDispatch();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async (action: McpPickerAction) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api<{ bot: BotAnnouncement }>(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", body: JSON.stringify({ mcpSwitch: action }) });
      dispatch({ type: "botPatched", bot: saved.bot });
      void loadMcpServers(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      void loadMcpServers(true);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, send };
}
