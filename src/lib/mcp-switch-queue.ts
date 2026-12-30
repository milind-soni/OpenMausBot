import type { McpPickerAction } from "../../shared/mcp-bot-access";

export interface McpClick { botId: string; action: McpPickerAction }

let unsaved: readonly McpClick[] = [];
let saving: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

const setUnsaved = (next: readonly McpClick[]) => {
  unsaved = next;
  for (const listener of listeners) listener();
};

export const unsavedMcpClicks = (): readonly McpClick[] => unsaved;

export const onMcpClicks = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Clicks go to the server one after another, so none is lost to the one before it. */
export function queueMcpClick(click: McpClick, save: () => Promise<void>): Promise<void> {
  setUnsaved([...unsaved, click]);
  const saved = saving.then(save).finally(() => setUnsaved(unsaved.filter((other) => other !== click)));
  saving = saved.catch(() => {});
  return saved;
}

/** Resolves once these bots' clicks are saved or refused, so a turn starts with the servers the page shows. */
export async function mcpClicksSettled(bots: readonly { id: string }[]): Promise<void> {
  if (unsaved.some((click) => bots.some(({ id }) => id === click.botId))) await saving;
}
