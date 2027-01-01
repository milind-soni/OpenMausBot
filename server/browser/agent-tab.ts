import { setTimeout as wait } from "node:timers/promises";
import { CdpConnection, type CdpSession } from "./cdp/connection.ts";
import { FrameTree, type FrameTreeNode } from "./cdp/frames.ts";
import { webSocketTransport } from "./cdp/transport.ts";

export type AgentCommand = (body: Record<string, unknown>) => Promise<{ success: boolean; data: Record<string, unknown> | null; error?: string }>;

export async function attach(connection: CdpConnection, targetId: string): Promise<{ session: CdpSession; tree: FrameTreeNode }> {
  const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const session = connection.session(sessionId);
  if (!session) throw new Error("The tab closed.");
  const { frameTree } = await session.send<{ frameTree: FrameTreeNode }>("Page.getFrameTree");
  return { session, tree: frameTree };
}

async function currentTab(command: AgentCommand): Promise<{ tab: string; url: string } | null> {
  const { success, data } = await command({ action: "tab_list" });
  if (!success || !Array.isArray(data?.tabs)) return null;
  const active = data.tabs.filter(tab => tab?.active === true);
  const tab = active[0];
  return active.length === 1 && typeof tab?.targetId === "string" && typeof tab.url === "string"
    ? { tab: tab.targetId, url: tab.url } : null;
}

export async function activeTab(command: AgentCommand, url?: string): Promise<string | null> {
  const active = await currentTab(command);
  return active && (url === undefined || active.url === url) && /^https?:\/\//iu.test(active.url) ? active.tab : null;
}

export async function connect(command: AgentCommand, url?: string) {
  const [tab, endpoint, { localDevToolsUrl }] = await Promise.all([
    activeTab(command, url), command({ action: "cdp_url" }), import("../browser-dialogs.ts"),
  ]);
  if (!tab) return null;
  const address = localDevToolsUrl(endpoint.data?.cdpUrl);
  if (!address) return null;
  const connection = new CdpConnection(await webSocketTransport(address, { timeoutMs: 1_500 }), { defaultTimeoutMs: 2_000 });
  return { tab, connection };
}

interface NavigationTimeout {
  url: string;
  timeoutMs: number;
  stalled?: { tab: string; startedAt: number };
}

// agent-browser 0.45 checks renderer liveness for up to three seconds after a stall.
// A second command timing out in the renderer can replace the original tab.
async function waitForCommit(command: AgentCommand, tab: string, url: string, current: () => boolean, remainingMs?: () => number) {
  const deadline = Date.now() + 15_000;
  let previous: string | undefined;
  while (current() && Date.now() < deadline && (remainingMs?.() ?? Infinity) > 6_000) {
    const started = Date.now();
    const active = await currentTab(command);
    if (active?.tab !== tab) return false;
    if (active.url === url) return true;
    if (previous !== undefined && previous !== active.url) return false;
    previous = active.url;
    if (Date.now() - started < 200) await wait(200);
  }
  return false;
}

// Chrome can download ordered scripts in parallel while a classic script blocks parsing or DOMContentLoaded.
const partialScriptQueue = `() => {
  const loading = document.readyState === "loading";
  const scripts = new Set();
  const pending = new Set();
  for (const script of document.scripts) {
    if (script.async || script.noModule || !script.src) continue;
    if (script.type && !/^(text|application)\\/javascript$/i.test(script.type.trim())) continue;
    const source = URL.parse(script.src);
    if (!source || source.origin !== location.origin) continue;
    source.hash = "";
    scripts.add(source.href);
    if (loading || script.defer) pending.add(source.href);
  }
  if (scripts.size < 2 || !pending.size) return false;
  let delivered = false;
  for (const timing of performance.getEntriesByType("resource")) {
    if (timing.initiatorType !== "script" || !timing.responseEnd || !scripts.has(timing.name)) continue;
    pending.delete(timing.name);
    if (timing.responseStatus >= 200 && timing.responseStatus < 300) delivered = true;
  }
  return delivered && pending.size > 0;
}`;

export async function recoverDocument(
  command: AgentCommand, { url, timeoutMs, stalled }: NavigationTimeout, current: () => boolean,
  remainingMs?: () => number, snapshot?: () => Promise<void>,
) {
  if (stalled && !await waitForCommit(command, stalled.tab, url, current, remainingMs)) return false;
  if (!current()) return false;
  const page = await connect(command, url);
  if (!page) return false;
  const { connection, tab } = page;
  try {
    if (stalled && stalled.tab !== tab) return false;
    const { session, tree } = await attach(connection, tab);
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    if (frames.main?.url !== url || !tree.frame.loaderId) return false;
    // A retry in a replacement document could modify the wrong page. Bind recovery to a single isolated execution context.
    const contextId = await frames.world(tree.frame.id);
    const sameDocument = async () => {
      const { frameTree } = await session.send<{ frameTree: FrameTreeNode }>("Page.getFrameTree", {}, { readOnly: true });
      return frameTree.frame.id === tree.frame.id && frameTree.frame.loaderId === tree.frame.loaderId;
    };
    if (!current() || !await sameDocument()) return false;
    const confirmed = async () => current() && await activeTab(command, url) === tab && await sameDocument() && current();
    let deadline = Date.now() + 15_000;
    let extended = false;
    // Chrome 151 can block both parsing and pointer input on a pending stylesheet.
    // Disabling it until paint lets parsing resume without cancelling scripts or the stylesheet request.
    const expression = (remaining: number) => `(async () => {
      const here = () => location.href === ${JSON.stringify(url)} && document.visibilityState === "visible";
      const parsed = () => !!performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd;
      if (!here() || performance.now() < ${timeoutMs} || performance.timeOrigin < ${stalled?.startedAt ?? 0}) return false;
      const waiting = ${!!stalled || extended};
      const painted = performance.getEntriesByType("paint").length > 0;
      const blocked = waiting || !document.body || document.readyState === "complete" || painted ? [] :
        Array.from(document.querySelectorAll('link[rel~="stylesheet" i][href]:not([rel~="alternate" i])'))
          .filter(link => !link.sheet && !link.disabled && matchMedia(link.media || "all").matches);
      if (${!extended} && !blocked.length && !parsed() && (${partialScriptQueue})()) return "queued";
      if (!waiting && (!document.body || (!blocked.length && !painted && !parsed()))) return false;
      const parsing = painted && document.readyState === "loading";
      const waitingForScripts = (waiting || (painted && document.readyState === "interactive")) && !parsed();
      const waitMs = Math.min(${remaining}, waitingForScripts ? 1_000 : painted && !parsed() ? 5_000 : 750);
      try {
        for (const link of blocked) link.disabled = true;
        return await new Promise(resolve => {
          const finish = ok => {
            clearTimeout(timer);
            document.removeEventListener("DOMContentLoaded", afterParse);
            resolve(ok);
          };
          const afterParse = () => requestAnimationFrame(() => requestAnimationFrame(() =>
            finish(here() && parsed() && document.body?.getClientRects().length > 0)));
          const timer = setTimeout(() => {
            const progressed = parsing && document.readyState !== "loading";
            finish((waitingForScripts || progressed) && here() ? "pending" : false);
          }, waitMs);
          if (parsed()) afterParse();
          else document.addEventListener("DOMContentLoaded", afterParse, { once: true });
        });
      } finally {
        for (const link of blocked) link.disabled = false;
      }
    })()`;
    while (current()) {
      const remaining = Math.min(deadline - Date.now(), (remainingMs?.() ?? Infinity) - 1_000);
      if (remaining <= 0) break;
      const { result } = await session.send<{ result: { value?: unknown } }>("Runtime.evaluate", {
        expression: expression(remaining), contextId, awaitPromise: true, returnByValue: true,
      }, { timeoutMs: Math.min(5_000, remaining) + 1_000 });
      if (result.value === "queued" && !extended) {
        extended = true;
        deadline += 15_000;
        continue;
      }
      if (result.value === "pending") continue;
      if (result.value !== true || !await confirmed()) return false;
      if (!snapshot) return true;
      await snapshot();
      return await confirmed();
    }
    return false;
  } finally {
    connection.close();
  }
}
