export const MCP_SIGN_IN_KEY_CREDENTIAL: "mcpSignInKey";
export const MCP_SIGN_IN_KEY_ENV: "OMB_MCP_SIGN_IN_KEY";
export function createMcpSignInKey(options: {
  packaged: boolean;
  available: () => Promise<boolean>;
  unreadable: () => boolean;
  read: () => Record<string, unknown> | null | undefined;
  update: (derive: (credentials: Record<string, unknown>) => Record<string, unknown>) => Promise<unknown>;
  log: (line: string) => void;
  env?: Record<string, string | undefined>;
  newKey?: () => string;
}): { ensure(): Promise<void>; env(): Record<string, string> };
