import { TransportError } from "../browser-lost-call.ts";
import { daemonSocketTimeout } from "../browser-tool-shape.ts";
import type { RelayCommand } from "../browser-runtime.ts";

type PageCommand = { action: "navigate"; url: string } | { action: "snapshot"; compact: boolean; interactive: true };

// agent-browser 0.45's MCP runs a new CLI process and polls it every 20 ms for each command.
// The daemon defaults to a non-interactive snapshot, while MCP defaults to interactive.
export function pageCommand(tool: string | undefined, args: unknown): PageCommand | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const fields = Object.keys(args);
  if (tool === "agent_browser_open" && fields.length === 1 && "url" in args && typeof args.url === "string" &&
      /^https?:\/\/\S+$/iu.test(args.url) && args.url.length <= 16_384 && URL.canParse(args.url)) {
    return { action: "navigate", url: args.url };
  }
  if (tool === "agent_browser_snapshot" && fields.every(k => k === "compact")) {
    if (!("compact" in args)) return { action: "snapshot", compact: false, interactive: true };
    if (typeof args.compact === "boolean") return { action: "snapshot", compact: args.compact, interactive: true };
  }
  return null;
}

type Send = (command: PageCommand, timeoutMs: number) => ReturnType<RelayCommand>;

export async function runPageCommand(send: Send, command: PageCommand, timeoutMs: number) {
  const answer = await send(command, timeoutMs).catch(() => {
    throw new TransportError("The browser daemon did not answer.");
  });
  const { success, data, error, warning } = answer;
  const output = command.action === "navigate" ? data?.title ?? data?.url : data?.snapshot;
  const valid = typeof output === "string" && (command.action === "navigate" || output.trim() !== "");
  const message = success && valid ? output || "(no output)" : error || "The browser returned an invalid page response.";
  const result = {
    content: [{ type: "text", text: warning ? message + "\n\nwarning: " + warning : message }],
    structuredContent: { response: answer },
    isError: !success || !valid,
  };
  if (daemonSocketTimeout(result)) throw new TransportError("Browser daemon connection timed out.");
  return result;
}
