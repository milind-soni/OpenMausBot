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

export async function activeTab(command: AgentCommand, url?: string): Promise<string | null> {
  const { data } = await command({ action: "tab_list" });
  if (!Array.isArray(data?.tabs)) return null;
  const active = data.tabs.filter((tab) => tab?.active === true);
  return active.length === 1 && (url === undefined || active[0].url === url) && /^https?:\/\//iu.test(active[0].url) && typeof active[0].targetId === "string" ? active[0].targetId : null;
}

export async function connect(command: AgentCommand, url?: string) {
  const { localDevToolsUrl } = await import("../browser-dialogs.ts");
  const [tab, endpoint] = await Promise.all([activeTab(command, url), command({ action: "cdp_url" })]);
  if (!tab) return null;
  const address = localDevToolsUrl(endpoint.data?.cdpUrl);
  if (!address) return null;
  const connection = new CdpConnection(await webSocketTransport(address, { timeoutMs: 1_500 }), { defaultTimeoutMs: 2_000 });
  return { tab, connection };
}

export async function recoverDocument(command: AgentCommand, { url, timeoutMs }: { url: string; timeoutMs: number }, current: () => boolean) {
  const page = await connect(command, url);
  if (!page) return false;
  const { connection, tab } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    if (frames.main?.url !== url || !tree.frame.loaderId) return false;
    // Bind the stop to one isolated execution context. A retry in a replacement document could cancel a different navigation.
    const contextId = await frames.world(tree.frame.id);
    if (!current()) return false;
    // In Chrome 151 a pending stylesheet can prevent first paint after DOMContentLoaded and block Input.dispatchMouseEvent.
    const expression = `(() => {
      const here = () => location.href === ${JSON.stringify(url)} && document.visibilityState === "visible";
      if (!here() || performance.now() < ${timeoutMs} || !document.body ||
          !performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd) return false;
      if (document.readyState !== "complete" && !performance.getEntriesByType("paint").length &&
          Array.from(document.querySelectorAll('link[rel~="stylesheet"]')).some(link => !link.sheet && !link.disabled && matchMedia(link.media || "all").matches)) {
        window.stop();
      }
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), 750);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve(here() && document.readyState !== "loading" && document.body?.getClientRects().length > 0);
        }));
      });
    })()`;
    const answer = await session.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true });
    return answer.result.value === true && current() && await activeTab(command, url) === tab && current();
  } finally {
    connection.close();
  }
}
