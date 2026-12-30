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

export async function recoverDocument(command: AgentCommand, { url, timeoutMs }: { url: string; timeoutMs: number }, current: () => boolean, remainingMs?: () => number) {
  const page = await connect(command, url);
  if (!page) return false;
  const { connection, tab } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    if (frames.main?.url !== url || !tree.frame.loaderId) return false;
    // A retry in a replacement document could modify the wrong page. Bind recovery to a single isolated execution context.
    const contextId = await frames.world(tree.frame.id);
    const budgetMs = Math.min(6_000, remainingMs?.() ?? 6_000);
    if (!current() || budgetMs < 1_000) return false;
    // Chrome 151 can block both parsing and pointer input on a pending stylesheet.
    // Disabling it until paint lets parsing resume without cancelling scripts or the stylesheet request.
    const expression = `(async () => {
      const here = () => location.href === ${JSON.stringify(url)} && document.visibilityState === "visible";
      const parsed = () => !!performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd;
      if (!here() || performance.now() < ${timeoutMs} || !document.body) return false;
      const painted = performance.getEntriesByType("paint").length > 0;
      const blocked = document.readyState === "complete" || painted ? [] :
        Array.from(document.querySelectorAll('link[rel~="stylesheet" i][href]:not([rel~="alternate" i])'))
          .filter(link => !link.sheet && !link.disabled && matchMedia(link.media || "all").matches);
      if (!blocked.length && !painted && !parsed()) return false;
      const waitMs = painted && !parsed() ? ${budgetMs - 1_000} : 750;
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
          const timer = setTimeout(() => finish(false), waitMs);
          if (parsed()) afterParse();
          else document.addEventListener("DOMContentLoaded", afterParse, { once: true });
        });
      } finally {
        for (const link of blocked) link.disabled = false;
      }
    })()`;
    const answer = await session.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, { timeoutMs: budgetMs });
    return answer.result.value === true && current() && await activeTab(command, url) === tab && current();
  } finally {
    connection.close();
  }
}
