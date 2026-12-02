import { hostedConnections, hostedMcpApp, SIMULAR_BOX_APP } from "@/lib/hosted-mcp-apps";
import type { McpServerSummary } from "@/lib/mcp-servers";
import type { ConfigStatus } from "@/state/store";

export type ProviderAccount = "signed-in" | "sign-in" | "connect";

/** Boat: a saved key, a sign-in or the plan's computers count as signed in; Sign in where "Sign in with Boat" is offered. */
export function boatAccount(config: Pick<ConfigStatus, "box"> | null | undefined): ProviderAccount {
  if (config?.box?.configured) return "signed-in";
  return config?.box?.signIn ? "sign-in" : "connect";
}

/** Simular Box: its hosted MCP card, signed in; Sign in when the card was added but its sign-in lapsed. */
export function simularAccount(servers: readonly McpServerSummary[] | null | undefined): ProviderAccount {
  const list = servers ?? [];
  if (hostedConnections(list)[SIMULAR_BOX_APP]) return "signed-in";
  return list.some((server) => hostedMcpApp(server)?.id === SIMULAR_BOX_APP) ? "sign-in" : "connect";
}

export function simularBoxConnected(servers: readonly McpServerSummary[] | null | undefined): boolean {
  return simularAccount(servers) === "signed-in";
}
