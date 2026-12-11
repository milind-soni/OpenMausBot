// The connected apps' sandbox: Composio's two code tools. Code run there works on Composio's servers, reaches every
// connected app, and can put a file in Composio's storage and get back a link anyone can open. So a Session is made
// without it, a turn gets it only when the person has set the bot to Full access, and each run waits on the person's
// approval. The app's server and the managed connection service (cloudflare/composio-broker) both read a request with
// the function below, so neither depends on the other being up to date.

export const APP_SANDBOX_TOOLS: readonly string[] = ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL"];

/** Sent by the app's server on a turn the sandbox is offered to. The service reaches the installation's sandbox
 * Session only for a request that carries it; one from an older app never does. */
export const APP_SANDBOX_HEADER = "x-omb-app-sandbox";

/** How a request uses the sandbox: `direct` is one tools/call naming a sandbox tool, the only form that can be shown
 * to the person and approved. `hidden` names one anywhere else (inside another tool's arguments, or in a batch of
 * requests), where no check reads it. */
export type AppSandboxUse = "none" | "direct" | "hidden";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Composio matches tool names in any letter case. */
const isSandboxTool = (value: unknown): boolean => typeof value === "string" && APP_SANDBOX_TOOLS.includes(value.trim().toUpperCase());

/** Whether a sandbox tool is named anywhere inside a value: as a string, or as a key. */
function namesSandboxTool(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (isSandboxTool(next)) return true;
    if (Array.isArray(next)) pending.push(...next);
    else if (isRecord(next)) {
      for (const [key, inner] of Object.entries(next)) {
        if (isSandboxTool(key)) return true;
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
  if (isSandboxTool(params.name)) return "direct";
  return namesSandboxTool(params.arguments) ? "hidden" : "none";
}
