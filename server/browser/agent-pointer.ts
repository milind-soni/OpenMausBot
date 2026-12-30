import { randomUUID } from "node:crypto";
import { confirmToggle, needsToggle, untilDialog } from "./cdp/actions.ts";
import { Dialogs } from "./cdp/dialogs.ts";
import { CdpConnection, type CdpSession } from "./cdp/connection.ts";
import { ACTION_DETAILS, ACTION_ROLES, ACTION_SELECTOR, CONTROL_SELECTOR } from "./cdp/controls.ts";
import { callInWorld, callOnNode, valueInWorld } from "./cdp/evaluate.ts";
import { DriverError } from "./cdp/errors.ts";
import { type agentBrowserText, selectorProbe, targetRefusal } from "./agent-selector.ts";
import { FrameTree, type FrameTreeNode } from "./cdp/frames.ts";
import { Mouse } from "./cdp/input.ts";
import { Navigations } from "./cdp/navigations.ts";
import { Lifecycle } from "./cdp/wait.ts";
import { Keyboard } from "./cdp/keyboard.ts";
import type { NodeHandle } from "./cdp/refs.ts";
import { resolveSelector } from "./cdp/selectors.ts";
import { checkPress, hoverDelivered, targetPoint, type PointerGuard } from "./cdp/target-point.ts";
import { webSocketTransport } from "./cdp/transport.ts";

export interface NativeRef {
  role: string;
  name: string;
  inFrame: boolean;
  frameRef?: string;
  anchor?: { tab: string; loader: string; token: string };
}
export type AgentCommand = (body: Record<string, unknown>) => Promise<{ success: boolean; data: Record<string, unknown> | null; error?: string }>;

interface AxNode {
  role?: { value?: string };
  name?: { value?: string };
  ignored?: boolean;
  backendDOMNodeId?: number;
}

const HOVER_CONFLICT = `(() => {
  const controls = '${CONTROL_SELECTOR}';
  let count = 0;
  for (let root = document; root;) {
    const path = root.querySelectorAll(":is(*):hover");
    for (const node of path) if (node.matches(controls) && ++count > 1) return true;
    root = path[path.length - 1]?.shadowRoot;
  }
  return false;
})()`;

export async function nestedHover(command: AgentCommand): Promise<boolean> {
  const answer = await command({ action: "evaluate", script: HOVER_CONFLICT });
  return answer.success && answer.data?.result === true;
}

async function attach(connection: CdpConnection, targetId: string): Promise<{ session: CdpSession; tree: FrameTreeNode }> {
  const { sessionId } = await connection.root.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const session = connection.session(sessionId);
  if (!session) throw new Error("The tab closed.");
  const { frameTree } = await session.send<{ frameTree: FrameTreeNode }>("Page.getFrameTree");
  return { session, tree: frameTree };
}

const axNodes = async (session: CdpSession, frameId: string) =>
  (await session.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId })).nodes;

const SAME_RECT = `function (box) {
  const rect = this.getBoundingClientRect();
  return this.isConnected && document.visibilityState === "visible" &&
    ["x", "y", "width", "height"].every(k => Number.isFinite(box[k]) && Math.abs(rect[k] - box[k]) < .5);
}`;

async function frameTargets(frames: FrameTree, ownerBox?: Record<string, unknown>) {
  const { mainSession, mainFrameId } = frames;
  const owners = (await axNodes(mainSession, mainFrameId)).flatMap(node =>
    !node.ignored && node.role?.value === "Iframe" && node.backendDOMNodeId ? [node.backendDOMNodeId] : []);
  if (owners.length > 12) return [];
  const rect = ownerBox && { x: ownerBox.x, y: ownerBox.y, width: ownerBox.width, height: ownerBox.height };
  const match = rect ? await Promise.all(owners.map(backendNodeId =>
    callOnNode<boolean>(frames, { session: mainSession, frameId: mainFrameId, backendNodeId }, SAME_RECT, [rect], { readOnly: true }))) : null;
  const selected = match ? owners.filter((_, i) => match[i]) : owners;
  if (ownerBox && selected.length !== 1) return [];
  return Promise.all(selected.map(async (backendNodeId) => {
    const { node } = await mainSession.send<{ node: { frameId: string } }>("DOM.describeNode", { backendNodeId });
    const frameId = node.frameId;
    if (!frameId) throw new Error("The frame closed.");
    if (!frames.get(frameId)) {
      const child = await attach(mainSession.connection, frameId);
      if (child.tree.frame.id !== frameId || child.tree.frame.parentId !== mainFrameId) throw new Error("The frame changed.");
      frames.watch(child.session, frameId);
      frames.adopt(child.tree, child.session);
    }
    return { frameId, session: frames.get(frameId)!.session };
  }));
}

const INDEX = "Symbol.for('omb.snapshot.nodes')";

const RECORD = `element => {
  if (!element.checkVisibility({ visibilityProperty: true }) || element.closest('[hidden],[inert],[aria-hidden="true"]')) return null;
  return (${ACTION_DETAILS})(element).identity;
}`;
const SAME_TARGET = `function (id, box, token) {
  if (this.getAttribute("id") !== id || !(${SAME_RECT}).call(this, box)) return false;
  if (token) {
    const index = globalThis[${INDEX}];
    if (!index || index.token !== token) return false;
    const root = this.getRootNode();
    if (!index.nodes.has(this) && !(root.mode === "closed" && index.nodes.has(root.host))) return false;
    if (this.matches('${ACTION_SELECTOR}') && (!index.records.has(this) || index.records.get(this) !== (${RECORD})(this))) {
      if (root.mode !== "closed" || index.nodes.has(this)) return false;
    }
  }
  return true;
}`;

async function matchingNode(frames: FrameTree, ref: NativeRef, id: unknown, box: Record<string, unknown>, ownerBox?: Record<string, unknown>): Promise<NodeHandle | null> {
  const targets = ref.inFrame ? await frameTargets(frames, ownerBox) : [{ session: frames.mainSession, frameId: frames.mainFrameId }];
  if (ref.anchor && (ref.role === "button" || ref.role === "link")) {
    const quick = await identifiedControl(frames, id, box, ref.role, ref.anchor.token);
    if (quick) return quick;
  }
  const choices = (await Promise.all(targets.map(async ({ session, frameId }) => {
    const nodes = await axNodes(session, frameId);
    return nodes.flatMap((node) => !node.ignored && node.backendDOMNodeId && key(node.role?.value ?? "", node.name?.value ?? "") === key(ref.role, ref.name)
      ? [{ session, frameId, backendNodeId: node.backendDOMNodeId }] : []);
  }))).flat();
  if (!choices.length || choices.length > 12) return null;
  const matches = await Promise.all(choices.map(node => callOnNode<boolean>(frames, node, SAME_TARGET, [id, box, ref.anchor?.token ?? null], { readOnly: true }).catch(() => false)));
  const found = choices.filter((_, i) => matches[i]);
  return found.length === 1 ? found[0]! : null;
}

async function identifiedControl(frames: FrameTree, id: unknown, box: Record<string, unknown>, role: string, token: string): Promise<NodeHandle | null> {
  const { session, result } = await callInWorld(frames, frames.mainFrameId, `function (id, box, role, token) {
    const matches = ${SAME_TARGET};
    const selector = role === "button" ? "button,[role=button]" : "a[href],[role=link]";
    let target;
    for (const node of document.querySelectorAll(id ? "#" + CSS.escape(id) : selector)) {
      const actual = node.getAttribute("role") || (node.matches("button") ? "button" : node.matches("a[href]") ? "link" : "");
      if (actual !== role || !matches.call(node, id, box, token)) continue;
      if (target) return null;
      target = node;
    }
    return target;
  }`, [id, box, role, token]);
  return result.objectId ? handleOf(session, frames.mainFrameId, result.objectId) : null;
}

type Label = ReturnType<typeof agentBrowserText>;

async function selectorNode(frames: FrameTree, selector: string, label: Label): Promise<NodeHandle> {
  if (label && !label.scope) return resolveSelector(frames, "text=" + (label.exact ? JSON.stringify(label.text) : label.text), { pointer: true });
  if (selector.startsWith("role=")) return resolveSelector(frames, selector);
  const { session, result } = await callInWorld(frames, frames.mainFrameId, `function () { return ${selectorProbe(label?.scope ?? selector, false, "node", label?.text)}; }`);
  if (!result.objectId) {
    const error = targetRefusal(result.value, undefined, selector);
    throw new DriverError(result.value === 0 ? "not-found" : "ambiguous", error.content[0]!.text);
  }
  return handleOf(session, frames.mainFrameId, result.objectId);
}

async function handleOf(session: CdpSession, frameId: string, objectId: string): Promise<NodeHandle> {
  try {
    const { node } = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId });
    return { session, frameId, backendNodeId: node.backendNodeId };
  } finally {
    void session.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

async function activeTab(command: AgentCommand, url?: string): Promise<string | null> {
  const { data } = await command({ action: "tab_list" });
  if (!Array.isArray(data?.tabs)) return null;
  const active = data.tabs.filter((tab) => tab?.active === true);
  return active.length === 1 && (url === undefined || active[0].url === url) && /^https?:\/\//iu.test(active[0].url) && typeof active[0].targetId === "string" ? active[0].targetId : null;
}

async function connect(command: AgentCommand, url?: string) {
  const { localDevToolsUrl } = await import("../browser-dialogs.ts");
  const [tab, endpoint] = await Promise.all([activeTab(command, url), command({ action: "cdp_url" })]);
  if (!tab) return null;
  const address = localDevToolsUrl(endpoint.data?.cdpUrl);
  if (!address) return null;
  const connection = new CdpConnection(await webSocketTransport(address, { timeoutMs: 1_500 }), { defaultTimeoutMs: 2_000 });
  return { tab, connection };
}

const key = (role: string, name: string) => JSON.stringify([role.toLowerCase(), name.trim().replace(/\s+/gu, " ")]);

export async function shadowFieldRef(command: AgentCommand, url: string, selector: string, refs: Iterable<[string, NativeRef]>): Promise<string | null> {
  const page = await connect(command, url);
  if (!page) return null;
  const { tab, connection } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    if (tree.frame.url !== url) return null;
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    const handle = await selectorNode(frames, selector, null);
    const { nodes } = await session.send<{ nodes: AxNode[] }>("Accessibility.queryAXTree", { backendNodeId: handle.backendNodeId });
    const node = nodes.find(n => !n.ignored && n.backendDOMNodeId === handle.backendNodeId);
    if (!node?.role?.value) return null;
    const wanted = key(node.role.value, node.name?.value ?? "");
    const matches = [...refs].filter(([, ref]) => !ref.inFrame && key(ref.role, ref.name) === wanted);
    if (matches.length !== 1) return null;
    const ref = "@" + matches[0]![0];
    const [id, box, active] = await Promise.all([
      command({ action: "getattribute", selector: ref, attribute: "id" }),
      command({ action: "boundingbox", selector: ref }),
      activeTab(command, url),
    ]);
    if (active !== tab || !id.success || id.data?.origin !== url || !box.success || !box.data) return null;
    const { x, y, width, height } = box.data;
    const same = await callOnNode<boolean>(frames, handle, `function (id, box) {
      return this.getRootNode().mode === "open" && !this.matches(":disabled") &&
        this.closest("[aria-disabled]")?.getAttribute("aria-disabled")?.toLowerCase() !== "true" &&
        (${SAME_TARGET}).call(this, id, box, null);
    }`, [id.data.value, { x, y, width, height }], { readOnly: true });
    return same ? ref : null;
  } finally {
    connection.close();
  }
}

// agent-browser 0.45 can recover a detached ref by role and name. A replacement must not inherit permission to click.
export async function indexTargets(command: AgentCommand) {
  const page = await connect(command);
  if (!page) return;
  const { connection, tab } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    const loader = tree.frame.loaderId;
    if (!loader) return;
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    const token = randomUUID();
    await valueInWorld(frames, tree.frame.id, `(() => {
      const nodes = new WeakSet();
      const records = new WeakMap();
      const collect = root => {
        for (const element of root.querySelectorAll("*")) {
          nodes.add(element);
          if (element.matches('${ACTION_SELECTOR}')) {
            const record = (${RECORD})(element);
            if (record) records.set(element, record);
          }
          if (element.shadowRoot) collect(element.shadowRoot);
        }
      };
      collect(document);
      globalThis[${INDEX}] = { token: ${JSON.stringify(token)}, nodes, records };
    })()`, { readOnly: false });
    return (refs: Iterable<NativeRef>) => {
      for (const ref of refs) if (!ref.inFrame && ref.name && (ACTION_ROLES.has(ref.role.toLowerCase()) || /^(disclosuretriangle|summary)$/iu.test(ref.role))) {
        ref.anchor = { tab, loader, token };
      }
    };
  } finally {
    connection.close();
  }
}

async function whenReady<T>(check: () => Promise<T>, deadline: number, retry: (error: DriverError) => boolean, beforeInput: () => void): Promise<T> {
  for (;;) {
    try {
      return await check();
    } catch (error) {
      const left = deadline - Date.now();
      if (left <= 0 || !(error instanceof DriverError) || !retry(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(50, left)));
      beforeInput();
    }
  }
}

export class UnconfirmedPointer extends Error {}

export type PointerAction = "click" | "hover" | "check" | "uncheck";

// Only the owning daemon's active tab may receive input. Neither a page-supplied point nor a name alone identifies the target.
export async function verifiedPointer(command: AgentCommand, url: string, selector: string, ref: NativeRef | undefined, label: Label, action: PointerAction, beforeInput: () => void): Promise<false | "done" | "dialog"> {
  if (!/^https?:\/\//iu.test(url)) return false;
  const click = action !== "hover";
  const checked = action === "check" ? true : action === "uncheck" ? false : undefined;
  const page = await connect(command, url);
  const unverified = () => {
    if (ref?.anchor || ref?.frameRef) throw new DriverError("stale-ref", "The target changed. Take a fresh snapshot before acting.");
    return false as const;
  };
  if (!page) return unverified();
  const { tab, connection } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    if (frames.main?.url !== url) return unverified();
    if (ref?.anchor && (ref.anchor.tab !== tab || ref.anchor.loader !== tree.frame.loaderId)) {
      throw new DriverError("stale-ref", "This ref belongs to a different page. Take a fresh snapshot.");
    }
    const lifecycle = new Lifecycle(session, tree.frame.id);
    const navigations = new Navigations(session, frames, lifecycle);
    const dialogs = new Dialogs();
    dialogs.watch(session);
    const [id, box, owner] = await Promise.all([
      ref && command({ action: "getattribute", selector, attribute: "id" }),
      ref && command({ action: "boundingbox", selector }),
      ref?.frameRef ? command({ action: "boundingbox", selector: "@" + ref.frameRef }) : null,
      session.send("Page.enable"),
      click && session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
    ]);
    const deadline = Date.now() + 300;
    let handle: NodeHandle;
    if (ref) {
      if (!id?.success || id.data?.origin !== url || !box?.success || !box.data) return unverified();
      const { x, y, width, height } = box.data;
      if (owner && (!owner.success || !owner.data)) return unverified();
      const match = await matchingNode(frames, ref, id.data.value, { x, y, width, height }, owner?.data ?? undefined);
      if (!match) return unverified();
      handle = { ...match, actionName: ref.name.trim().replace(/\s+/gu, " ") };
    } else {
      handle = await whenReady(() => selectorNode(frames, selector, label), deadline, error => error.code === "not-found", beforeInput);
    }
    if (handle.session !== session) {
      dialogs.watch(handle.session);
      await handle.session.send("Page.enable");
    }
    if (checked !== undefined && !await needsToggle(frames, handle, checked)) return "done";
    beforeInput();
    await handle.session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: handle.backendNodeId }).catch(() => {});
    const mouse = new Mouse(session, new Keyboard(session, { mac: process.platform === "darwin" }));
    const guard: PointerGuard = {};
    const locate = () => targetPoint(frames, handle, { wantEnabled: click, waitForStable: !click, guard });
    const pending = (error: DriverError) => error.code === "covered" || error.code === "not-editable" || error.code === "not-visible";
    let centered = false;
    let point = await whenReady(() => locate().catch(async (error: unknown) => {
      if (centered || !(error instanceof DriverError) || error.code !== "covered") throw error;
      beforeInput();
      centered = true;
      await callOnNode(frames, handle, 'function () { this.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); }');
      return locate();
    }), deadline, pending, beforeInput);
    for (let moves = 0; ; moves++) {
      beforeInput();
      if (await untilDialog({ dialogs }, mouse.move(point.x, point.y))) {
        if (click) throw new DriverError("dialog-pending", "A dialog opened before the click. Answer it and take a fresh snapshot.");
        return "dialog";
      }
      if (!click && await hoverDelivered(frames, handle, guard)) return "done";
      const [currentTab, hit] = await whenReady(() => Promise.all([
        activeTab(command, url), targetPoint(frames, handle, { wantEnabled: click, preferred: point, guard }),
      ]), deadline, pending, beforeInput);
      if (currentTab !== tab) throw new DriverError("stale-ref", "The active tab changed. Take a fresh snapshot.");
      if (!ref && !selector.startsWith("role=") && (await selectorNode(frames, selector, label)).backendNodeId !== handle.backendNodeId) {
        throw new DriverError("stale-ref", "The target changed. Take a fresh snapshot.");
      }
      if (click && !guard.retryMove && hit.x === point.x && hit.y === point.y) break;
      if (!click && (moves === 2 || Date.now() >= deadline)) throw new DriverError("not-visible", "The frame did not receive the hover.");
      if (moves === 2) throw new DriverError("not-visible", "The target is moving. Wait for it to settle.");
      point = hit;
    }
    if (checked !== undefined && !await needsToggle(frames, handle, checked)) {
      await checkPress(frames, guard);
      return "done";
    }
    beforeInput();
    const mark = navigations.mark();
    try {
      if (await untilDialog({ dialogs }, mouse.clickHere("left", 1))) return "dialog";
    } catch {
      await mouse.releaseAll();
      throw new UnconfirmedPointer("The browser did not confirm the pointer press.");
    }
    const confirmed = Promise.all([checkPress(frames, guard), navigations.follow(mark, 2_000)]).then(() => {});
    if (await untilDialog({ dialogs }, confirmed)) return "dialog";
    if (checked !== undefined) await confirmToggle(frames, handle, checked);
    return "done";
  } finally {
    connection.close();
  }
}
