import { grantScopedApps, normalizeConnectorScopes, type ConnectorScopes } from "../shared/connector-scopes.ts";
import type { ConnectorToolGrant } from "../shared/wire.ts";
import { parseConnectorTools } from "./connector-tools.ts";
import type { BotRecord, StoreChange } from "./store.ts";

export interface BotConnectorAccessPatch {
  composio?: boolean | null;
  connectorScopes?: ConnectorScopes | null;
  connectorTools?: Record<string, ConnectorToolGrant> | null;
}

export function applyBotConnectorAccessPatch(deps: {
  bots: readonly BotRecord[];
  own(id: string): BotRecord | null;
  saveBots(bots: BotRecord[]): void;
  emit(change: StoreChange): void;
}, changes: ReadonlyArray<{ id: string; patch: BotConnectorAccessPatch }>): BotRecord[] {
  const byId = new Map(changes.map((change) => [change.id, change.patch]));
  if (byId.size !== changes.length || [...byId.keys()].some((id) => !deps.own(id))) throw new Error("unknown bot in connector access update");
  const nextBots = deps.bots.map((bot) => {
    const patch = byId.get(bot.id);
    if (!patch) return bot;
    const next = { ...bot };
    if (Object.hasOwn(patch, "composio")) {
      if (patch.composio === null) delete next.composio;
      else next.composio = patch.composio;
    }
    if (Object.hasOwn(patch, "connectorScopes")) {
      if (patch.connectorScopes === null) delete next.connectorScopes;
      else {
        const scopes = normalizeConnectorScopes(patch.connectorScopes);
        if (!scopes) throw new Error("connectorScopes must be valid");
        next.connectorScopes = scopes;
      }
    }
    if (Object.hasOwn(patch, "connectorTools")) {
      if (patch.connectorTools === null) delete next.connectorTools;
      else {
        const parsed = parseConnectorTools(patch.connectorTools);
        if (!parsed.ok) throw new Error(parsed.error);
        next.connectorTools = parsed.grants;
      }
    }
    grantScopedApps(next);
    return next;
  });
  const changed = nextBots.filter((bot, index) => bot !== deps.bots[index]);
  if (!changed.length) return [];
  deps.saveBots(nextBots);
  for (const next of changed) {
    const bot = deps.own(next.id);
    if (!bot) continue;
    for (const key of ["composio", "connectorScopes", "connectorTools"] as const) {
      if (!Object.hasOwn(next, key)) delete bot[key];
    }
    Object.assign(bot, next);
    deps.emit({ type: "bot", botId: bot.id, threadIds: [] });
  }
  return changed;
}

export function addsAppGrant(keys: string[], bot: BotRecord | null | undefined): boolean {
  return keys.some(key => key.startsWith("app-tool:") && !bot?.alwaysAllow?.includes(key));
}
