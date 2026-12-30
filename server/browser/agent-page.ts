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

type Send = (command: Record<string, unknown>, timeoutMs: number) => ReturnType<RelayCommand>;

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

const DIALOG_BUTTONS = `(() => {
  const labels = [];
  for (const dialog of document.querySelectorAll('dialog[open], [role="dialog" i], [role="alertdialog" i], [aria-modal="true" i]')) {
    for (const button of dialog.querySelectorAll('button, [role="button" i]')) {
      if (!button.checkVisibility({ visibilityProperty: true }) || button.closest('[inert], [aria-hidden="true" i]')) continue;
      const label = button.getAttribute("aria-label") || button.innerText;
      if (label && label.length <= 256) labels.push(label);
      if (labels.length >= 16) return { url: location.href, labels };
    }
  }
  return { url: location.href, labels };
})()`;

export async function missingDialogButtons(send: Send, snapshot: Awaited<ReturnType<typeof runPageCommand>>, timeoutMs: number) {
  const data = snapshot.structuredContent.response.data;
  if (snapshot.isError || typeof data?.origin !== "string" || !data.refs || typeof data.refs !== "object") return false;
  const answer = await send({ action: "evaluate", script: DIALOG_BUTTONS }, timeoutMs).catch((error: unknown) => {
    if (error instanceof TransportError) throw error;
    return null;
  });
  const result = answer?.data?.result;
  if (!answer?.success || !result || typeof result !== "object" || !("url" in result) || result.url !== data.origin ||
      !("labels" in result) || !Array.isArray(result.labels) || !result.labels.length) return false;
  const normalize = (label: string) => label.replace(/\s+/gu, " ").trim().toLowerCase();
  const names = new Set(Object.values(data.refs).flatMap(ref =>
    ref?.role === "button" && typeof ref.name === "string" ? [normalize(ref.name)] : []));
  return result.labels.some(label => {
    const name = typeof label === "string" ? normalize(label) : "";
    return name !== "" && !names.has(name);
  });
}
