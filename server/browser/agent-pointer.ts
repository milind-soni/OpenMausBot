import { controlKey, VISIBLE_ACTION } from "./agent-capture.ts";
import { attachEmbedded, type AxNode, axNodes, frameOwners, frameTargets, prepareEmbedded, SAME_RECT } from "./agent-frames.ts";
import type { NativeRef } from "./agent-index.ts";
import { type agentBrowserText, selectorProbe, targetRefusal } from "./agent-selector.ts";
import { activeTab, attach, connect, type AgentCommand } from "./agent-tab.ts";
import { confirmToggle, needsToggle, untilDialog, withPressGuard } from "./cdp/actions.ts";
import type { CdpSession } from "./cdp/connection.ts";
import {
  ACTION_ROLE, ACTION_ROLES, ACTION_SELECTOR, BUTTON_SELECTOR, CHOICE_SELECTOR, CONTROL_SELECTOR, FIELD_ROLES, SNAPSHOT_FOR,
} from "./cdp/controls.ts";
import { Dialogs } from "./cdp/dialogs.ts";
import { DriverError } from "./cdp/errors.ts";
import { callInWorld, callOnNode } from "./cdp/evaluate.ts";
import { replaceSelection, textEntry } from "./cdp/field-edit.ts";
import { FrameTree } from "./cdp/frames.ts";
import { Mouse } from "./cdp/input.ts";
import { Keyboard } from "./cdp/keyboard.ts";
import { Navigations } from "./cdp/navigations.ts";
import type { NodeHandle } from "./cdp/refs.ts";
import { resolveSelector } from "./cdp/selectors.ts";
import { checkPress, hoverDelivered, targetPoint } from "./cdp/target-point.ts";
import { Lifecycle } from "./cdp/wait.ts";

export { indexTargets, type NativeRef } from "./agent-index.ts";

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

const SAME_TARGET = `function (id, box, token) {
  if (this.getAttribute("id") !== id || !(${SAME_RECT}).call(this, box)) return false;
  if (token) {
    const index = (${SNAPSHOT_FOR})(token);
    if (!index?.nodes.has(this)) return false;
    if (this.matches('${ACTION_SELECTOR}') && (!index.records.has(this) || index.records.get(this) !== (${VISIBLE_ACTION})(this)?.identity)) return false;
  }
  return true;
}`;

async function fieldByBox(frames: FrameTree, frameId: string, id: unknown, box: Record<string, unknown>, ref: NativeRef) {
  const { session, result } = await callInWorld(frames, frameId, `function (id, box) {
    const fields = document.querySelectorAll(id ? "#" + CSS.escape(id) : "input,textarea,[contenteditable]");
    let target;
    for (const field of fields) {
      if (field.getAttribute("id") !== id || !(${SAME_RECT}).call(field, box)) continue;
      if (target) return null;
      target = field;
    }
    return target;
  }`, [id, box]);
  if (!result.objectId) return null;
  const node = await handleOf(session, frameId, result.objectId);
  const { nodes } = await session.send<{ nodes: AxNode[] }>("Accessibility.queryAXTree", { backendNodeId: node.backendNodeId });
  return nodes.some(n => !n.ignored && n.backendDOMNodeId === node.backendNodeId &&
    controlKey(n.role?.value ?? "", n.name?.value ?? "") === controlKey(ref.role, ref.name)) ? node : null;
}

async function matchingNode(frames: FrameTree, ref: NativeRef, id: unknown, box: Record<string, unknown>, ownerBox?: Record<string, unknown>, fill = false): Promise<NodeHandle | null> {
  const anchor = fill ? ref.fieldAnchor ?? ref.anchor : ref.anchor;
  const path = anchor?.path;
  if (ref.inFrame && anchor && !path?.length) return null;
  let parentId = frames.mainFrameId;
  for (const owner of path?.slice(0, -1) ?? []) {
    const [parent] = await frameTargets(frames, [owner], undefined, parentId);
    if (!parent) return null;
    parentId = parent.frameId;
  }
  const targets = ref.inFrame ? await frameTargets(frames, path ? path.slice(-1) : await frameOwners(frames), ownerBox, parentId) :
    [{ session: frames.mainSession, frameId: frames.mainFrameId }];
  if (fill && !ref.anchor && targets.length === 1 && FIELD_ROLES.has(ref.role)) {
    const field = await fieldByBox(frames, targets[0]!.frameId, id, box, ref);
    if (field) return field;
  }
  if (ref.anchor && targets.length === 1 && ACTION_ROLES.has(ref.role)) {
    const quick = await identifiedControl(frames, targets[0]!.frameId, id, box, ref.role, ref.anchor.token);
    if (quick) return quick;
  }
  const choices = (await Promise.all(targets.map(async ({ session, frameId }) => {
    const nodes = await axNodes(session, frameId);
    return nodes.flatMap((node) => !node.ignored && node.backendDOMNodeId && controlKey(node.role?.value ?? "", node.name?.value ?? "") === controlKey(ref.role, ref.name)
      ? [{ session, frameId, backendNodeId: node.backendDOMNodeId }] : []);
  }))).flat();
  if (!choices.length || choices.length > 12) return null;
  const matches = await Promise.all(choices.map(node => callOnNode<boolean>(frames, node, SAME_TARGET, [id, box, ref.anchor?.token ?? null], { readOnly: true }).catch(() => false)));
  const found = choices.filter((_, i) => matches[i]);
  return found.length === 1 ? found[0]! : null;
}

async function actionAtRef(
  frames: FrameTree, ref: NativeRef, id: unknown, box: Record<string, unknown>,
  command: AgentCommand, selector: string, ownerBox?: Record<string, unknown>,
) {
  let node = await matchingNode(frames, ref, id, box, ownerBox);
  if (node && !ref.repeated) return node;
  const bounds = async () => {
    const { success, data } = await command({ action: "boundingbox", selector });
    if (!success || !data) return;
    const { x, y, width, height } = data;
    return { x, y, width, height };
  };
  const next = await bounds();
  if (!next) return null;
  const moved = next.x !== box.x || next.y !== box.y || next.width !== box.width || next.height !== box.height;
  if (moved) node = await matchingNode(frames, ref, id, next, ownerBox);
  if (!node || !ref.repeated) return node;
  // A same-name sibling may now occupy the measured rectangle. Only the daemon knows which ref was requested.
  const current = moved ? await bounds() : next;
  if (!current || !ref.anchor) return null;
  const same = await callOnNode<boolean>(frames, node, SAME_TARGET, [id, current, ref.anchor.token], { readOnly: true });
  return same ? node : null;
}

async function identifiedControl(frames: FrameTree, frameId: string, id: unknown, box: Record<string, unknown>, role: string, token: string): Promise<NodeHandle | null> {
  const { session, result } = await callInWorld(frames, frameId, `function (id, box, role, token) {
    const matches = ${SAME_TARGET};
    const selector = role === "button" ? "${BUTTON_SELECTOR},[role=button i]" : role === "link" ? "a[href],[role=link i]" :
      role === "checkbox" || role === "radio" ? "${CHOICE_SELECTOR},[role]" : "[role]";
    let target;
    for (const node of document.querySelectorAll(id ? "#" + CSS.escape(id) : selector)) {
      const actual = (${ACTION_ROLE})(node);
      if (actual !== role || !matches.call(node, id, box, token)) continue;
      if (target) return null;
      target = node;
    }
    return target;
  }`, [id, box, role, token]);
  return result.objectId ? handleOf(session, frameId, result.objectId) : null;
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
    const wanted = controlKey(node.role.value, node.name?.value ?? "");
    const matches = [...refs].filter(([, ref]) => !ref.inFrame && controlKey(ref.role, ref.name) === wanted);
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

async function whenReady<T>(check: () => Promise<T>, deadline: number, retry: (error: DriverError) => boolean, beforeInput: () => void): Promise<T> {
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof DriverError) || !retry(error)) throw error;
      const left = deadline - Date.now();
      const motion = error.detail?.motionMs;
      const motionBudget = left + 1_000;
      const wait = typeof motion === "number" && motion > 0 && motion <= motionBudget ? motion : left;
      if (wait <= 0) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(50, wait)));
      beforeInput();
    }
  }
}

export class UnconfirmedPointer extends Error {}

export type PointerAction = "click" | "hover" | "check" | "uncheck";

// Only the owning daemon's active tab may receive input. Neither a page-supplied point nor a name alone identifies the target.
export async function verifiedAction(command: AgentCommand, url: string, selector: string, ref: NativeRef | undefined, label: Label, action: PointerAction | { text: string }, beforeInput: () => void): Promise<false | "done" | "dialog" | { warning: string }> {
  if (!/^https?:\/\//iu.test(url)) return false;
  const click = typeof action === "string" && action !== "hover";
  const checked = action === "check" ? true : action === "uncheck" ? false : undefined;
  const inspect = () => Promise.all([
    ref && command({ action: "getattribute", selector, attribute: "id" }),
    ref && command({ action: "boundingbox", selector }),
    ref?.frameRef ? command({ action: "boundingbox", selector: "@" + ref.frameRef }) : null,
  ] as const);
  const connecting = connect(command, url);
  const identity = ref && (ref.anchor || typeof action === "object") ? inspect().catch((error: unknown) => ({ error })) : null;
  const page = await connecting;
  const anchor = typeof action === "object" ? ref?.fieldAnchor ?? ref?.anchor : ref?.anchor;
  const unverified = () => {
    if (anchor || ref?.frameRef) throw new DriverError("stale-ref", "The target changed. Take a fresh snapshot before acting.");
    return false as const;
  };
  if (!page) return unverified();
  const { tab, connection } = page;
  try {
    const { session, tree } = await attach(connection, tab);
    const frames = new FrameTree(session, tree.frame.id);
    frames.adopt(tree);
    if (frames.main?.url !== url) return unverified();
    if (anchor && (anchor.tab !== tab || anchor.loader !== tree.frame.loaderId)) {
      throw new DriverError("stale-ref", "This ref belongs to a different page. Take a fresh snapshot.");
    }
    const lifecycle = new Lifecycle(session, tree.frame.id);
    const navigations = new Navigations(session, frames, lifecycle);
    const dialogs = new Dialogs();
    dialogs.watch(session);
    const [control] = await Promise.all([
      identity ?? inspect(),
      session.send("Page.enable"),
      click && session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
    ]);
    if ("error" in control) throw control.error;
    const [id, box, owner] = control;
    const embedded = typeof action === "object" && !ref?.inFrame ? prepareEmbedded(frames).catch((error: unknown) => ({ error })) : null;
    const deadline = Date.now() + 300;
    let handle: NodeHandle;
    if (ref) {
      if (!id?.success || id.data?.origin !== url || !box?.success || !box.data) return unverified();
      const { x, y, width, height } = box.data;
      if (owner && (!owner.success || !owner.data)) return unverified();
      const rect = { x, y, width, height };
      const match = ref.anchor && typeof action === "string" && ACTION_ROLES.has(ref.role)
        ? await actionAtRef(frames, ref, id.data.value, rect, command, selector, owner?.data ?? undefined)
        : await matchingNode(frames, ref, id.data.value, rect, owner?.data ?? undefined, typeof action === "object");
      if (!match) return unverified();
      handle = { ...match, actionName: ref.name.trim().replace(/\s+/gu, " ") };
    } else {
      handle = await whenReady(() => selectorNode(frames, selector, label), deadline, error => error.code === "not-found", beforeInput);
    }
    if (handle.session !== session) {
      dialogs.watch(handle.session);
      await handle.session.send("Page.enable");
    }
    if (typeof action === "object") {
      const [editable, active, prepared] = await Promise.all([textEntry(frames, handle, ref?.fieldAnchor?.token), activeTab(command, url), embedded ?? attachEmbedded(frames)]);
      if (prepared) throw prepared.error;
      if (!editable) return false;
      handle.fieldBinding = editable.binding;
      if (active !== tab) throw new DriverError("stale-ref", "The active tab changed. Take a fresh snapshot.");
      beforeInput();
      const keyboard = new Keyboard(session, { mac: process.platform === "darwin" });
      const edit = replaceSelection(frames, handle, keyboard, action.text, { beforeInput, discoverFrames: () => attachEmbedded(frames) });
      if (await untilDialog({ dialogs }, edit)) return "dialog";
      if (editable.maxLength >= 0 && action.text.length > editable.maxLength) {
        return { warning: "value_truncated: The text exceeds the field's character limit (maxlength). Check how much was accepted." };
      }
      return "done";
    }
    if (checked !== undefined && !await needsToggle(frames, handle, checked)) return "done";
    beforeInput();
    await handle.session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: handle.backendNodeId }).catch(() => {});
    const mouse = new Mouse(session, new Keyboard(session, { mac: process.platform === "darwin" }));
    return await withPressGuard<"done" | "dialog">(frames, dialogs, click, async guard => {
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
        const hit = await whenReady(async () => {
          const [current, confirmed] = await Promise.allSettled([
            activeTab(command, url), targetPoint(frames, handle, { wantEnabled: click, preferred: point, guard }),
          ]);
          if (current.status === "rejected") throw current.reason;
          if (current.value !== tab) throw new DriverError("stale-ref", "The active tab changed. Take a fresh snapshot.");
          if (confirmed.status === "rejected") throw confirmed.reason;
          return confirmed.value;
        }, deadline, pending, beforeInput);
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
    });
  } finally {
    connection.close();
  }
}
