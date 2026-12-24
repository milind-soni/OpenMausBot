// The connected apps' sandbox: Composio's code tools. Code run there works on Composio's servers, reaches every
// connected app, and can put a file in Composio's storage and get back a link anyone can open. The managed connection
// service (cloudflare/composio-broker) never offers it: its Sessions are made without it, and it refuses these tools
// by name. With the person's own Composio key the app's server offers it at Full access, where it runs as any call
// does at Full access (server/outbound-hold.ts). Both read a request with the function below, so neither depends on the other being up to date.

export const APP_SANDBOX_TOOLS: readonly string[] = ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL"];

/** How a request uses the sandbox: `direct` is one tools/call naming a sandbox tool, the only form that can be shown
 * to the person and approved. `hidden` names one anywhere else (inside another tool's arguments, or in a batch of
 * requests), where no check reads it. */
export type AppSandboxUse = "none" | "direct" | "hidden";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A tool that runs code on Composio's servers, in any spelling: Composio matches names in any letter case, an MCP
 * client may put its server's name in front (`mcp__composio__COMPOSIO_REMOTE_BASH_TOOL`), and Composio's
 * code-interpreter toolkit (`CODEINTERPRETER_…`) is a sandbox of the same kind under another name. */
export function isAppSandboxTool(value: unknown): boolean {
  // One word, as a tool name is: a sentence that mentions a tool is not a call to it.
  if (typeof value !== "string" || !/^\s*[\w.:/-]{1,200}\s*$/.test(value)) return false;
  const name = value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return /(?:^|_)COMPOSIO_REMOTE_(?:WORKBENCH|BASH|BASH_TOOL)$/.test(name) || /(?:^|_)CODEINTERPRETER_[A-Z0-9_]+$/.test(name);
}

/** Whether a sandbox tool is named anywhere inside a value: as a string, or as a key. */
function namesSandboxTool(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (isAppSandboxTool(next)) return true;
    if (Array.isArray(next)) pending.push(...next);
    else if (isRecord(next)) {
      for (const [key, inner] of Object.entries(next)) {
        if (isAppSandboxTool(key)) return true;
        pending.push(inner);
      }
    }
  }
  return false;
}

/** Reads one parsed MCP request body. */
export function appSandboxUse(body: unknown): AppSandboxUse {
  if (Array.isArray(body)) return body.some((frame) => appSandboxUse(frame) !== "none") ? "hidden" : "none";
  if (!isRecord(body) || body.method !== "tools/call") return "none";
  const params = isRecord(body.params) ? body.params : {};
  if (isAppSandboxTool(params.name)) return "direct";
  return namesSandboxTool(params.arguments) ? "hidden" : "none";
}
