export type HarnessMcpKind = "browser" | "computer" | "data" | "email" | "device" | "icloudcalendar";

export function parseHarnessMcpKind(value: unknown): HarnessMcpKind | null {
  return value === "browser" || value === "computer" || value === "data" || value === "email" || value === "device" || value === "icloudcalendar" ? value : null;
}

/** Codex starts every MCP server from one shared environment, so each harness family needs its own token variable. */
export function harnessMcpTokenEnv(kind: HarnessMcpKind): string {
  return `OMB_MCP_TOKEN_${kind.toUpperCase()}`;
}
