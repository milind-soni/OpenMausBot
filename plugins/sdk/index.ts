import type {
  UiPluginConnectorAccountsResult,
  UiPluginConnectorCallParams,
  UiPluginConnectorCallResult,
} from "../../shared/ui-plugins";

export type {
  UiPluginConnectorAccount,
  UiPluginConnectorAccountsResult,
  UiPluginConnectorCallParams,
  UiPluginConnectorCallResult,
} from "../../shared/ui-plugins";

export interface MausbotPluginBridge {
  theme: "light" | "dark";
  room: boolean;
  send(text: string): Promise<void>;
  open(url: string): Promise<void>;
  setContext(text: string): Promise<void>;
  state: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value?: unknown): Promise<void>;
    keys(): Promise<string[]>;
  };
  photoFrame?: { request(params: Record<string, unknown>): Promise<unknown> };
  connector?: {
    accounts(app: string): Promise<UiPluginConnectorAccountsResult>;
    call(params: UiPluginConnectorCallParams): Promise<UiPluginConnectorCallResult>;
  };
}

declare global {
  interface Window {
    mausbot?: MausbotPluginBridge;
  }
}

export function getMausbotBridge(): MausbotPluginBridge {
  if (typeof window === "undefined" || !window.mausbot) {
    throw new Error("window.mausbot is unavailable outside the OpenMausBot app frame.");
  }
  return window.mausbot;
}

export async function getConnectorAccounts(app: string): Promise<UiPluginConnectorAccountsResult> {
  const bridge = getMausbotBridge();
  if (!bridge.connector) {
    throw new Error("Connector capability is not enabled for this plugin.");
  }
  return bridge.connector.accounts(app);
}

export async function callConnectorTool(
  params: UiPluginConnectorCallParams,
): Promise<UiPluginConnectorCallResult> {
  const bridge = getMausbotBridge();
  if (!bridge.connector) {
    throw new Error("Connector capability is not enabled for this plugin.");
  }
  return bridge.connector.call(params);
}

export async function getPluginState<T = unknown>(key: string): Promise<T | undefined> {
  return getMausbotBridge().state.get<T>(key);
}

export async function setPluginState(key: string, value?: unknown): Promise<void> {
  return getMausbotBridge().state.set(key, value);
}

export async function listPluginStateKeys(): Promise<string[]> {
  return getMausbotBridge().state.keys();
}

export async function openExternal(url: string): Promise<void> {
  return getMausbotBridge().open(url);
}
