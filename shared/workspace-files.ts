/** Which engines keep the per-bot workspaces this app runs tasks in. The rest are chat-only: they cannot continue a
 * limited AI's work in the same project folder, so they never take over a turn that failed there. */
const CHAT_ONLY_DRIVERS: ReadonlySet<string> = new Set(["grok", "openai-compat", "minimax", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta"]);

/** Whether an engine kind drives the per-bot workspaces this app runs tasks in (not a chat-only relay). */
export function supportsWorkspaceFiles(driverKind: string): boolean {
  return !CHAT_ONLY_DRIVERS.has(driverKind);
}
