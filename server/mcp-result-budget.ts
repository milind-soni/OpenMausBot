import { brokerRemoteMcp, type BrokerTurn } from "./bot-box/broker-mcp.ts";
import type { AppConfig } from "./config.ts";
import type { McpServerSpec, SendTurnInput } from "./contracts.ts";
import { oauthServersOf } from "./mcp-oauth-mark.ts";
import { parseStoredMcpServer } from "./mcp-registry.ts";
import type { McpServerApp } from "./mcp-server-app.ts";
import type { TurnMcpBroker } from "./turn-mcp-broker.ts";

export function customMcpResultBudgets(cfg: AppConfig, names: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of names) {
    const raw = cfg.mcpServers?.[name];
    if (raw === undefined) continue;
    const parsed = parseStoredMcpServer(name, raw);
    if (parsed.ok && parsed.server.resultBudget !== undefined) out[name] = parsed.server.resultBudget;
  }
  return out;
}

/** Budgets ride beside the specs, so a server mounted ungated never carries a field its engine rejects. */
export function attachCustomMcp(
  integrations: Pick<NonNullable<SendTurnInput["integrations"]>, "custom" | "customResultBudgets">,
  custom: Record<string, McpServerSpec>,
  cfg: AppConfig,
  /** The turn, so a URL server's secret headers stay with the credential broker on a boxed Cloud home (server/bot-box). */
  turn?: BrokerTurn,
  /** The connected app a URL server's sign-in refusal points to instead, when this turn can use it. */
  appFor?: (name: string, url: string) => McpServerApp | null,
  /** Servers whose bearer came from an OAuth manager and may refresh between turns. */
  oauthManaged: ReadonlySet<string> = oauthServersOf(custom) ?? new Set(),
  /** Brokers OAuth-backed URL servers where the bot box is off, so a refreshed bearer keeps the engine warm. */
  turnBroker?: TurnMcpBroker,
): void {
  if (!Object.keys(custom).length) return;
  const boxed = turn ? brokerRemoteMcp(custom, turn, undefined, appFor) : custom;
  if (boxed !== custom) integrations.custom = boxed;
  else if (turn && turnBroker) {
    const managed = Object.fromEntries(Object.entries(custom).filter(([name]) => oauthManaged.has(name)));
    const mounted = turnBroker.mount(managed, turn, { appFor });
    integrations.custom = Object.keys(managed).length ? { ...custom, ...mounted.servers } : custom;
  } else integrations.custom = custom;
  const budgets = customMcpResultBudgets(cfg, Object.keys(custom));
  if (Object.keys(budgets).length) integrations.customResultBudgets = budgets;
}
