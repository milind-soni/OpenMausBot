export type ComputerPanelView = "computer" | "android" | "browser" | "routines" | "files" | "data" | "remote";

/** `remote`: the bot has made a page that works an app on the person's computer. */
type PanelTabsContext = { advanced: boolean; androidConnected: boolean; remote?: boolean };

export function computerPanelTabs({ advanced, androidConnected, remote }: PanelTabsContext): ComputerPanelView[] {
  const android = androidConnected ? (["android"] as const) : [];
  const remotes = remote ? (["remote"] as const) : [];
  return advanced
    ? [...remotes, "computer", "routines", ...android, "browser", "data"]
    : [...remotes, "computer", ...android, "browser", "data", "files"];
}

export function resolveComputerPanelView(view: ComputerPanelView, context: PanelTabsContext): ComputerPanelView {
  return computerPanelTabs(context).includes(view) ? view : "computer";
}

const STORAGE_PREFIX = "omb-computer-panel-view";

function storageKey(botId: string): string {
  return `${STORAGE_PREFIX}:${botId}`;
}

export function readComputerPanelView(
  botId: string,
  storage: Pick<Storage, "getItem"> = localStorage,
): ComputerPanelView {
  try {
    const value = storage.getItem(storageKey(botId));
    if (value === "android" || value === "browser" || value === "routines" || value === "files" || value === "data" || value === "remote") return value;
  } catch {
  }
  return "computer";
}

export function writeComputerPanelView(
  botId: string,
  view: ComputerPanelView,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(storageKey(botId), view);
  } catch {
  }
}
