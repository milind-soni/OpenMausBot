import { TransportError } from "../browser-lost-call.ts";
import { daemonSocketTimeout } from "../browser-tool-shape.ts";
import type { RelayCommand } from "../browser-runtime.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { ACTION_DETAILS, ACTION_SELECTOR } from "./cdp/controls.ts";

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

interface DialogInventory {
  url: string;
  controls: Array<{ role: string; name: string; count: number }>;
}

const OPENING_CONTROLS = `(() => {
  const dialog = 'dialog[open],[role="dialog" i],[role="alertdialog" i],[aria-modal="true" i]';
  const hidden = '[inert],[aria-hidden="true" i]';
  const roots = [];
  const visit = (root, inside) => {
    roots.push({ root, inside });
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot && !node.closest(hidden)) visit(node.shadowRoot, inside || !!node.closest(dialog));
    }
  };
  visit(document, false);
  if (!roots.some(({ root }) => root.querySelector(dialog))) return;
  const details = ${ACTION_DETAILS};
  const seen = new Map();
  for (const { root, inside } of roots) {
    for (const node of root.querySelectorAll('${ACTION_SELECTOR}')) {
      if (!node.checkVisibility({ visibilityProperty: true }) || node.closest(hidden)) continue;
      const { role, name } = details(node);
      const key = JSON.stringify([role, name]);
      const item = seen.get(key) || { role, name, count: 0, dialog: false };
      item.count++;
      item.dialog ||= inside || !!node.closest(dialog);
      seen.set(key, item);
    }
  }
  return { url: location.href, controls: Array.from(seen.values()).filter(item => item.dialog).slice(0, 64) };
})()`;

type Snapshot = Awaited<ReturnType<typeof runPageCommand>>;

export function missingDialogControls(snapshot: Snapshot, current: DialogInventory | undefined) {
  const data = snapshot.structuredContent.response.data;
  if (snapshot.isError || !current?.controls.length || current.url !== data?.origin || !data.refs || typeof data.refs !== "object") return false;
  const key = (role: string, name: string) => JSON.stringify([role.toLowerCase(), name.replace(/\s+/gu, " ").trim()]);
  const counts = new Map<string, number>();
  for (const ref of Object.values(data.refs)) {
    if (typeof ref?.role !== "string") continue;
    const id = key(ref.role, typeof ref.name === "string" ? ref.name : "");
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return current.controls.some(({ role, name, count }) => count > (counts.get(key(role, name)) ?? 0));
}

export type OpeningCheck = (session: CdpSession, contextId: number, loadingUrl: string | null) => Promise<"refresh" | "loading" | undefined>;

const WAIT_FOR_LOAD = `new Promise(resolve => {
  const finish = value => {
    clearTimeout(timer);
    removeEventListener("load", loaded);
    resolve(value);
  };
  const loaded = () => {
    if (document.readyState === "complete") finish(location.href);
  };
  const timer = setTimeout(() => finish(null), 4_000);
  addEventListener("load", loaded);
  loaded();
})`;

export function checkOpening(first: Promise<Snapshot>, remaining: () => number): OpeningCheck {
  return async (session, contextId, loadingUrl) => {
    const snapshot = await first;
    const data = snapshot.structuredContent.response.data;
    if (snapshot.isError || typeof data?.origin !== "string") return;
    if (loadingUrl === data.origin) {
      if (remaining() < 5_000) return "loading";
      const loaded = await session.send<{ result: { value?: string } }>("Runtime.evaluate", {
        expression: WAIT_FOR_LOAD, contextId, awaitPromise: true, returnByValue: true,
      }, { timeoutMs: 4_500, readOnly: true }).catch(() => null);
      return loaded?.result.value === loadingUrl ? "refresh" : "loading";
    }
    if (remaining() <= 500) return;
    const { result } = await session.send<{ result: { value?: DialogInventory } }>("Runtime.evaluate", {
      expression: OPENING_CONTROLS, contextId, returnByValue: true,
    }, { timeoutMs: 500, readOnly: true });
    return missingDialogControls(snapshot, result.value) ? "refresh" : undefined;
  };
}
