import type { FillLoginDeps, LoginFrame } from "../login-fill.ts";
import { clickAt, type PointerContext } from "./cdp/actions.ts";
import { CdpConnection, type CdpSession, type Params } from "./cdp/connection.ts";
import { Dialogs } from "./cdp/dialogs.ts";
import { callOnNode, valueInWorld } from "./cdp/evaluate.ts";
import { FrameTree, type FrameRecord, type FrameTreeNode } from "./cdp/frames.ts";
import { Mouse } from "./cdp/input.ts";
import { Keyboard } from "./cdp/keyboard.ts";
import { resolveFrameCss } from "./cdp/selectors.ts";
import { webSocketTransport } from "./cdp/transport.ts";

const MAX_LOGIN_FRAMES = 32;
const ATTACH_TIMEOUT_MS = 3_000;

async function visibleOwner(tree: FrameTree, frame: FrameRecord): Promise<boolean> {
  const parent = frame.parentId === null ? undefined : tree.get(frame.parentId);
  if (!parent) return false;
  try {
    const { backendNodeId } = await parent.session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id });
    return await callOnNode<boolean>(tree, { frameId: parent.id, session: parent.session, backendNodeId }, `function () {
      const box = this.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && this.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }`, [], { readOnly: true });
  } catch { return false; }
}

export async function loginFrames(
  pointer: PointerContext,
  currentPointer: () => PointerContext | Promise<PointerContext> = () => pointer,
): Promise<LoginFrame[]> {
  const tree = pointer.frames;
  const main = tree.main;
  if (!main) return [];
  const children = new Map<string, FrameRecord[]>();
  for (const frame of tree.all()) {
    if (!frame.parentId) continue;
    const siblings = children.get(frame.parentId) ?? [];
    siblings.push(frame);
    children.set(frame.parentId, siblings);
  }
  const frames: LoginFrame[] = [];
  const pending = (children.get(main.id) ?? []).slice(0, MAX_LOGIN_FRAMES);
  for (const frame of pending) {
    if (!frame.loaderId || !await visibleOwner(tree, frame)) continue;
    const ancestorDocuments = new Map<string, string | null>();
    for (let parent = frame.parentId; parent !== null;) {
      const record = tree.get(parent);
      if (!record) break;
      ancestorDocuments.set(parent, record.loaderId);
      parent = record.parentId;
    }
    if (!ancestorDocuments.has(main.id)) continue;
    const bound = (current: FrameTree, topOrigin: string) => {
      const active = current.get(frame.id);
      return active?.loaderId === frame.loaderId && active.parentId === frame.parentId
        && URL.parse(current.main?.url ?? "")?.origin === topOrigin
        && [...ancestorDocuments].every(([id, loaderId]) => current.get(id)?.loaderId === loaderId);
    };
    frames.push({
      id: frame.id,
      parentId: frame.parentId === main.id ? null : frame.parentId,
      url: frame.url,
      evaluate: async (script, topOrigin) => {
        const { frames: current } = await currentPointer();
        if (!bound(current, topOrigin)) return null;
        return valueInWorld(current, frame.id, script, { readOnly: false });
      },
      click: async (selector, topOrigin) => {
        const current = await currentPointer();
        await clickAt(current, async () => {
          if (!bound(current.frames, topOrigin)) throw new Error("The login frame moved.");
          return resolveFrameCss(current.frames, frame.id, selector);
        }, { timeoutMs: ATTACH_TIMEOUT_MS });
      },
      gone: async (topOrigin) => !bound((await currentPointer()).frames, topOrigin),
    });
    pending.push(...(children.get(frame.id) ?? []).slice(0, MAX_LOGIN_FRAMES - pending.length));
  }
  return frames;
}

async function attachFrames(connection: CdpConnection, targetId: string): Promise<PointerContext> {
  const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const main = connection.session(sessionId);
  if (!main) throw new Error("The login tab closed.");
  const frames = new FrameTree(main, targetId);
  const dialogs = new Dialogs();
  const attaching = new Set<Promise<void>>();
  let watched = 0;
  const watch = async (session: CdpSession): Promise<void> => {
    dialogs.watch(session);
    session.on("Target.attachedToTarget", (params: Params) => {
      const info = params.targetInfo as { type?: string; targetId?: string } | undefined;
      const child = connection.session(String(params.sessionId));
      if (!child || info?.type !== "iframe" || !info.targetId || watched >= MAX_LOGIN_FRAMES) return;
      watched++;
      frames.watch(child, info.targetId);
      const setup = watch(child).catch(() => {}).finally(() => attaching.delete(setup));
      attaching.add(setup);
    });
    await session.send("Page.enable");
    await session.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }, { exclude: true }] });
    const { frameTree } = await session.send<{ frameTree: FrameTreeNode }>("Page.getFrameTree");
    frames.adopt(frameTree, session);
  };
  await watch(main);
  while (attaching.size) await Promise.all(attaching);
  return { frames, dialogs, mouse: new Mouse(main, new Keyboard(main, { mac: process.platform === "darwin" })), bringToFront: async () => { await main.send("Page.bringToFront"); } };
}

/** agent-browser 0.39's frame command changes selector lookup, but eval still runs in the main document. */
export function agentBrowserLoginFrames(engine: FillLoginDeps["engine"]): Pick<FillLoginDeps, "frames" | "closeFrames"> {
  let targetId: string | undefined;
  let attaching: Promise<{ connection: CdpConnection; pointer: PointerContext }> | undefined;
  async function connect() {
    if (!targetId) {
      const answer = await engine(["tab", "list"]);
      const tabs = answer?.tabs as Array<{ active?: boolean; targetId?: string }> | undefined;
      targetId = Array.isArray(tabs) ? tabs.find((tab) => tab.active === true)?.targetId : undefined;
      if (!targetId) throw new Error("No active login tab.");
    }
    const url = (await engine(["get", "cdp-url"]))?.cdpUrl;
    if (typeof url !== "string" || !/^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/devtools\/browser\/[\w-]+$/u.test(url)) {
      throw new Error("The login tab has no local browser connection.");
    }
    const connection = new CdpConnection(await webSocketTransport(url, { timeoutMs: ATTACH_TIMEOUT_MS }), { defaultTimeoutMs: ATTACH_TIMEOUT_MS });
    try { return { connection, pointer: await attachFrames(connection, targetId) }; }
    catch (error) { connection.close(); throw error; }
  }
  const attached = () => attaching ??= connect();
  return {
    frames: async () => {
      const { pointer } = await attached();
      return loginFrames(pointer, async () => (await attached()).pointer);
    },
    closeFrames: async () => {
      const current = attaching;
      attaching = undefined;
      (await current?.catch(() => undefined))?.connection.close();
    },
  };
}
