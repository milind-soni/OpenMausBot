import { randomUUID } from "node:crypto";
import { confirmToggle, needsToggle, untilDialog } from "./cdp/actions.ts";
import { Dialogs } from "./cdp/dialogs.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { ACTION_DETAILS, ACTION_ROLE, ACTION_ROLES, ACTION_SELECTOR, BUTTON_SELECTOR, CHOICE_SELECTOR, CONTROL_SELECTOR, FIELD_BINDING, FIELD_ROLES, FIELD_SELECTOR, SNAPSHOT_INDEX as INDEX, VISIBLE_CONTROL } from "./cdp/controls.ts";
import { callInWorld, callOnNode, resolveInWorld, valueInWorld } from "./cdp/evaluate.ts";
import { DriverError, isGone } from "./cdp/errors.ts";
import { type agentBrowserText, selectorProbe, targetRefusal } from "./agent-selector.ts";
import { replaceSelection, textEntry } from "./cdp/field-edit.ts";
import { FrameTree } from "./cdp/frames.ts";
import { Mouse } from "./cdp/input.ts";
import { Navigations } from "./cdp/navigations.ts";
import { Lifecycle } from "./cdp/wait.ts";
import { Keyboard } from "./cdp/keyboard.ts";
import type { NodeHandle } from "./cdp/refs.ts";
import { resolveSelector } from "./cdp/selectors.ts";
import { checkPress, hoverDelivered, targetPoint, type PointerGuard } from "./cdp/target-point.ts";
import type { OpeningCheck } from "./agent-page.ts";
import { activeTab, attach, connect, type AgentCommand } from "./agent-tab.ts";

type SnapshotAnchor = { tab: string; loader: string; token: string; frameOwner?: number };

export interface NativeRef {
  role: string;
  name: string;
  inFrame: boolean;
  frameRef?: string;
  anchor?: SnapshotAnchor;
  fieldAnchor?: SnapshotAnchor;
}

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

const axNodes = async (session: CdpSession, frameId: string) =>
  (await session.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId })).nodes;

const SAME_RECT = `function (box) {
  const rect = this.getBoundingClientRect();
  return this.isConnected && document.visibilityState === "visible" &&
    ["x", "y", "width", "height"].every(k => Number.isFinite(box[k]) && Math.abs(rect[k] - box[k]) < .5);
}`;

const FRAME_LIMIT = 12;

async function frameOwners(frames: FrameTree) {
  const { mainSession, mainFrameId } = frames;
  const owners = (await axNodes(mainSession, mainFrameId)).flatMap(node =>
    !node.ignored && node.role?.value === "Iframe" && node.backendDOMNodeId ? [node.backendDOMNodeId] : []);
  return owners.length > FRAME_LIMIT ? [] : owners;
}

async function frameTargets(frames: FrameTree, owners: number[], ownerBox?: Record<string, unknown>) {
  const { mainSession, mainFrameId } = frames;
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
    return { frameId, session: frames.get(frameId)!.session, frameOwner: backendNodeId };
  }));
}

// Chrome lists out-of-process frames as separate targets outside Page.getFrameTree.
async function attachEmbedded(frames: FrameTree) {
  const connection = frames.mainSession.connection;
  type Target = { targetId: string; type: string; parentFrameId?: string; parentId?: string };
  const { targetInfos } = await connection.root.send<{ targetInfos: Target[] }>("Target.getTargets", { filter: [{ type: "iframe" }] });
  const seen = new Set<string>();
  for (;;) {
    const children = targetInfos.filter(({ targetId, type, parentFrameId, parentId }) => {
      const parent = parentFrameId && frames.get(parentFrameId);
      const current = frames.get(targetId);
      return type === "iframe" && parent && frames.rootOf(parent.session) === parentId &&
        (!current || current.session === parent.session) && !seen.has(targetId);
    });
    if (!children.length) return;
    await Promise.all(children.map(async ({ targetId, parentFrameId }) => {
      seen.add(targetId);
      const child = await attach(connection, targetId).catch((error: unknown) => {
        if (isGone(error)) return null;
        throw error;
      });
      if (!child || child.session.detached) return;
      if (child.tree.frame.id !== targetId || child.tree.frame.parentId !== parentFrameId) throw new Error("The frame changed.");
      frames.watch(child.session, targetId);
      frames.adopt(child.tree, child.session);
    }));
  }
}

async function prepareEmbedded(frames: FrameTree) {
  await attachEmbedded(frames);
  for (const frame of frames.all()) {
    if (frame.id !== frames.mainFrameId) void frames.world(frame.id).catch(() => {});
  }
}

const HIDDEN = '[inert],[aria-hidden="true" i]';
const VISIBLE_ACTION = `element => {
  if (!(${VISIBLE_CONTROL})(element) || element.closest('${HIDDEN}')) return null;
  return (${ACTION_DETAILS})(element);
}`;
const SAME_TARGET = `function (id, box, token) {
  if (this.getAttribute("id") !== id || !(${SAME_RECT}).call(this, box)) return false;
  if (token) {
    const index = globalThis[${INDEX}];
    if (!index || index.token !== token || !index.nodes.has(this)) return false;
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
    key(n.role?.value ?? "", n.name?.value ?? "") === key(ref.role, ref.name)) ? node : null;
}

async function matchingNode(frames: FrameTree, ref: NativeRef, id: unknown, box: Record<string, unknown>, ownerBox?: Record<string, unknown>, fill = false): Promise<NodeHandle | null> {
  const anchor = fill ? ref.fieldAnchor ?? ref.anchor : ref.anchor;
  const owner = anchor?.frameOwner;
  if (ref.inFrame && anchor && !owner) return null;
  const targets = ref.inFrame ? await frameTargets(frames, owner ? [owner] : await frameOwners(frames), ownerBox) :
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
    return nodes.flatMap((node) => !node.ignored && node.backendDOMNodeId && key(node.role?.value ?? "", node.name?.value ?? "") === key(ref.role, ref.name)
      ? [{ session, frameId, backendNodeId: node.backendDOMNodeId }] : []);
  }))).flat();
  if (!choices.length || choices.length > 12) return null;
  const matches = await Promise.all(choices.map(node => callOnNode<boolean>(frames, node, SAME_TARGET, [id, box, ref.anchor?.token ?? null], { readOnly: true }).catch(() => false)));
  const found = choices.filter((_, i) => matches[i]);
  return found.length === 1 ? found[0]! : null;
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

const CAN_HOST = `node => node.localName.includes("-") || /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(node.localName)`;

const SHADOW_HOSTS = `function (token, focusedOnly, ...roots) {
  const index = globalThis[${INDEX}];
  if (index?.token !== token) return;
  if (focusedOnly) {
    const host = index.focusHost?.deref();
    return host?.isConnected ? [host] : [];
  }
  const hosts = [];
  const canHost = ${CAN_HOST};
  const visit = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!index.nodes.has(node)) continue;
      if (node.shadowRoot) visit(node.shadowRoot);
      else if (canHost(node)) hosts.push(node);
    }
  };
  if (!roots.length) visit(document);
  for (const root of roots) {
    if (root.mode !== "closed" || !root.isConnected || !index.nodes.has(root.host)) continue;
    index.collect(root);
    visit(root);
  }
  return hosts;
}`;

// Chrome 151 exposes a host's shadow root ID in the shallow serialization, even for a closed root.
async function indexClosedRoots(frames: FrameTree, frameId: string, token: string, signal: AbortSignal, focusedOnly: boolean) {
  type Host = { value?: { shadowRoot?: { value?: { mode?: string; backendNodeId?: number } } } };
  const objectGroup = "omb-roots-" + token;
  await frames.inWorld(frameId, async (session, contextId) => {
    const pending: number[] = [];
    try {
      do {
        const ids = pending.splice(0, 32);
        const resolved = await Promise.all(ids.map(id => resolveInWorld(session, id, contextId, objectGroup).catch(() => null)));
        const roots = resolved.flatMap(objectId => objectId ? [{ objectId }] : []);
        if (ids.length && !roots.length) continue;
        const { result } = await session.send<{ result: { deepSerializedValue?: { value?: Host[] } } }>("Runtime.callFunctionOn", {
          executionContextId: contextId, objectGroup, functionDeclaration: SHADOW_HOSTS,
          arguments: [{ value: token }, { value: focusedOnly && !ids.length }, ...roots],
          serializationOptions: { serialization: "deep", maxDepth: 3, additionalParameters: { maxNodeDepth: 0 } },
        });
        for (const host of result.deepSerializedValue?.value ?? []) {
          const root = host.value?.shadowRoot?.value;
          if (root?.mode === "closed" && root.backendNodeId) pending.push(root.backendNodeId);
        }
      } while (pending.length && !signal.aborted);
    } finally {
      void session.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  });
}

const CAPTURE_DOCUMENT = `function capture(document, token) {
    const location = document.location;
    const current = document.defaultView[${INDEX}];
    if (current?.token === token) return current.summary;
    const nodes = new WeakSet();
    const records = new WeakMap();
    const fields = new WeakMap();
    const replacements = new Map();
    const identity = ${FIELD_BINDING};
    const describe = ${VISIBLE_ACTION};
    let focus = document.activeElement;
    let modal = focus?.closest("dialog:modal");
    while (focus?.shadowRoot?.activeElement) {
      focus = focus.shadowRoot.activeElement;
      modal = focus.closest("dialog:modal") || modal;
    }
    if (!modal && (!focus || focus === document.body)) modal = document.querySelector("dialog:modal");
    const counts = Object.create(null);
    const count = (element, role, amount = 1) => {
      if (!modal || modal.contains(element)) counts[role] = (counts[role] || 0) + amount;
    };
    const fieldRoles = new Set(${JSON.stringify([...FIELD_ROLES])});
    const collect = root => {
      for (const element of root.querySelectorAll("select,input,textarea,[contenteditable],:is(div,span)[role=textbox i]")) {
        if (element.localName === "select") {
          if (!element.checkVisibility({ visibilityProperty: true }) || element.closest('${HIDDEN}')) continue;
          count(element, "option", element.options.length);
          if (!element.multiple && element.size <= 1) count(element, "field");
        } else if (!element.closest('[hidden],${HIDDEN}')) {
          const editable = element.matches('${FIELD_SELECTOR}');
          const role = element.getAttribute("role")?.trim().toLowerCase();
          if ((role ? fieldRoles.has(role) : editable) && element.checkVisibility({ visibilityProperty: true })) {
            count(element, "field");
          }
          if (!editable) continue;
          const key = identity(element);
          fields.set(element, key);
          replacements.set(key, replacements.has(key) ? null : new WeakRef(element));
        }
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.add(node);
        if (node.shadowRoot && !node.closest('${HIDDEN}')) collect(node.shadowRoot);
      }
      for (const element of root.querySelectorAll('${ACTION_SELECTOR}')) {
        const details = describe(element);
        if (!details) continue;
        records.set(element, details.identity);
        count(element, details.role.toLowerCase());
      }
    };
    collect(document);
    const focusHost = focus && focus !== document.body && !focus.shadowRoot && !focus.isContentEditable &&
      (${CAN_HOST})(focus) ? new WeakRef(focus) : undefined;
    const summary = { loadingUrl: document.readyState === "complete" ? null : location.href, counts, focusHost: !!focusHost };
    document.defaultView[${INDEX}] = { token, nodes, records, fields, replacements, collect, focusHost, summary };
    return summary;
  }`;

function indexDocument(frames: FrameTree, frameId: string, token: string) {
  return valueInWorld<{ loadingUrl: string | null; counts: Record<string, number>; focusHost: boolean }>(frames, frameId, `(${CAPTURE_DOCUMENT})(document, ${JSON.stringify(token)})`, { readOnly: false });
}

function bindAnchor(ref: NativeRef, anchor: SnapshotAnchor) {
  if (FIELD_ROLES.has(ref.role.toLowerCase())) ref.fieldAnchor = anchor;
  else ref.anchor = anchor;
}

function takeRole(counts: Record<string, number>, role: string) {
  const type = FIELD_ROLES.has(role) ? "field" : role === "summary" ? "disclosuretriangle" : role;
  if (!counts[type]) return false;
  counts[type]--;
  return true;
}

// Chrome 151 shares the named isolated world across same-origin frames in a renderer.
const INDEX_FRAME_OWNERS = `function (token, includePage) {
  const queue = [];
  const visit = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.localName === "iframe" && node.checkVisibility({ visibilityProperty: true }) && !node.closest('${HIDDEN}')) queue.push(node);
      if (node.shadowRoot && !node.closest('${HIDDEN}')) visit(node.shadowRoot);
    }
  };
  visit(document);
  if (queue.length > ${FRAME_LIMIT}) return [];
  const capture = ${CAPTURE_DOCUMENT};
  if (includePage || document.readyState !== "complete") capture(document, token);
  const owners = [];
  for (const frame of queue) {
    const { x, y, width, height } = frame.getBoundingClientRect();
    const name = frame.hasAttribute("aria-labelledby") ? "" : (frame.getAttribute("aria-label") || frame.title).trim().replace(/\\s+/g, " ");
    let counts;
    try {
      const child = frame.contentDocument;
      if (child && !frame.hasAttribute("sandbox") && location.origin !== "null" && child.location.origin === location.origin) {
        const captured = capture(child, token);
        if (!captured.focusHost) counts = captured.counts;
      }
    } catch {}
    owners.push([frame, JSON.stringify({ name, rect: [x, y, width, height], counts })]);
  }
  return owners;
}`;

async function indexFrameOwners(frames: FrameTree, token: string, includePage: boolean) {
  type Row = { value?: [{ value?: { backendNodeId?: number } }, { value?: string }] };
  type Description = { name: string; rect: number[]; counts?: Record<string, number> };
  return frames.inWorld(frames.mainFrameId, async (session, executionContextId) => {
    const { result } = await session.send<{ result: { objectId?: string; deepSerializedValue?: { value?: Row[] } } }>("Runtime.callFunctionOn", {
      executionContextId, functionDeclaration: INDEX_FRAME_OWNERS, arguments: [{ value: token }, { value: includePage }],
      serializationOptions: { serialization: "deep", maxDepth: 3, additionalParameters: { maxNodeDepth: 0 } },
    });
    if (result.objectId) void session.send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
    return (result.deepSerializedValue?.value ?? []).flatMap(({ value }) => {
      const owner = value?.[0].value?.backendNodeId;
      const text = value?.[1]?.value;
      return owner && text ? [{ owner, ...JSON.parse(text) as Description }] : [];
    });
  });
}

const CAPTURE_FRAME = `function (token, ...nodes) {
  const page = (${CAPTURE_DOCUMENT})(document, token);
  const index = globalThis[${INDEX}];
  const visited = new Set();
  const include = root => {
    if (!(root instanceof ShadowRoot) || visited.has(root)) return;
    visited.add(root);
    include(root.host.getRootNode());
    if (root.mode === "closed" && index.nodes.has(root.host)) index.collect(root);
  };
  for (const node of nodes) {
    if (node.isConnected && node.ownerDocument === document) include(node.getRootNode());
  }
  return page;
}`;

async function indexIsolatedFrame(frames: FrameTree, session: CdpSession, frameId: string, token: string, refs: NativeRef[]) {
  const wanted = new Set(refs.map(ref => key(ref.role, ref.name)));
  const [contextId, nodes] = await Promise.all([frames.world(frameId), axNodes(session, frameId).catch(() => [])]);
  const targets = nodes.flatMap(node =>
    !node.ignored && node.backendDOMNodeId && wanted.has(key(node.role?.value ?? "", node.name?.value ?? ""))
      ? [node.backendDOMNodeId] : []);
  if (!targets.length || targets.length > 12) return indexDocument(frames, frameId, token);
  const objectGroup = "omb-frame-" + token;
  try {
    const resolved = await Promise.all(targets.map(id => resolveInWorld(session, id, contextId, objectGroup).catch(() => null)));
    const args = resolved.flatMap(objectId => objectId ? [{ objectId }] : []);
    const { result } = await session.send<{ result: { value?: { counts: Record<string, number>; focusHost: boolean } } }>("Runtime.callFunctionOn", {
      executionContextId: contextId, objectGroup, functionDeclaration: CAPTURE_FRAME,
      arguments: [{ value: token }, ...args], returnByValue: true,
    });
    if (!result.value) throw new DriverError("execution", "The frame could not be indexed.");
    return result.value;
  } finally {
    void session.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

async function indexFrames(
  frames: FrameTree, command: AgentCommand, groups: Map<string, NativeRef[]>, names: Map<string, string>,
  anchor: SnapshotAnchor, signal: AbortSignal, includePage: boolean,
) {
  if (groups.size > FRAME_LIMIT) return;
  const boxes = await indexFrameOwners(frames, anchor.token, includePage).catch(() => []);
  const known = boxes.length >= groups.size;
  const owners = known ? boxes.map(b => b.owner) : await frameOwners(frames);
  if (!owners.length || signal.aborted) return;
  const byName = new Map(boxes.map(box => [box.name, box.owner]));
  const named = known && byName.size === boxes.length && byName.size === names.size && !byName.has("") &&
    new Set(names.values()).size === names.size && [...names.values()].every(name => byName.has(name));
  await Promise.allSettled([...groups].map(async ([frameRef, refs]) => {
    const owner = named && byName.get(names.get(frameRef) ?? "");
    let box: Record<string, unknown> | undefined;
    if (!owner && (owners.length !== 1 || groups.size !== 1)) {
      const answer = await command({ action: "boundingbox", selector: "@" + frameRef });
      if (!answer.success || !answer.data) return;
      box = answer.data;
    }
    let selected = owner ? [owner] : owners;
    if (known && box) {
      const actual = [box.x, box.y, box.width, box.height];
      selected = boxes.flatMap(({ owner, rect }) =>
        rect.every((val, i) => typeof val === "number" && typeof actual[i] === "number" && Math.abs(val - actual[i]) < .5) ? [owner] : []);
      if (selected.length !== 1) return;
    }
    const captured = known ? boxes.find(entry => entry.owner === selected[0]) : undefined;
    const roles = captured?.counts;
    const missingRole = roles && refs.some(ref => !takeRole(roles, ref.role.toLowerCase()));
    if (captured && roles && !missingRole) {
      const child = { ...anchor, frameOwner: captured.owner };
      for (const ref of refs) bindAnchor(ref, child);
      return;
    }
    const [target] = await frameTargets(frames, selected, known ? undefined : box);
    if (!target || signal.aborted) return;
    const { frameId, frameOwner } = target;
    if (roles) {
      const child = { ...anchor, frameOwner };
      for (const ref of refs) bindAnchor(ref, child);
      await indexClosedRoots(frames, frameId, anchor.token, signal, false);
      return;
    }
    const token = randomUUID();
    const { counts, focusHost } = await indexIsolatedFrame(frames, target.session, frameId, token, refs);
    const child = { ...anchor, token, frameOwner };
    for (const ref of refs) bindAnchor(ref, child);
    const missing = refs.some(ref => !takeRole(counts, ref.role.toLowerCase()));
    if (!signal.aborted && (missing || focusHost)) {
      await indexClosedRoots(frames, frameId, token, signal, !missing);
    }
  }));
}

// agent-browser 0.45 can recover a detached ref by role and name. A replacement must not inherit permission to click.
export async function indexTargets(command: AgentCommand, signal: AbortSignal) {
  const page = await connect(command);
  if (!page) return;
  const { connection, tab } = page;
  if (signal.aborted) { connection.close(); return; }
  signal.addEventListener("abort", () => connection.close(), { once: true });
  const { session, tree } = await attach(connection, tab);
  const loader = tree.frame.loaderId;
  if (!loader) return;
  const frames = new FrameTree(session, tree.frame.id);
  frames.adopt(tree);
  const token = randomUUID();
  const main = tree.frame.id;
  let withFrames = false;
  const pageIndex = frames.world(main).then(() => withFrames ? null : indexDocument(frames, main, token)).catch(() => null);
  let loadingUrl: string | null = null;
  const review = async (check: OpeningCheck) => check(session, await frames.world(tree.frame.id), loadingUrl);
  const bind = async (refs: Iterable<[string, NativeRef]>) => {
    const anchor = { tab, loader, token };
    const children = new Map<string, NativeRef[]>();
    const names = new Map<string, string>();
    const roles: string[] = [];
    for (const [id, ref] of refs) {
      const role = ref.role.toLowerCase();
      if (role === "iframe" && !ref.inFrame) names.set(id, ref.name);
      if (!ACTION_ROLES.has(role) && !FIELD_ROLES.has(role) && role !== "disclosuretriangle" && role !== "summary") continue;
      bindAnchor(ref, anchor);
      if (!ref.inFrame) {
        roles.push(role);
      } else if (ref.frameRef) {
        const group = children.get(ref.frameRef) ?? [];
        group.push(ref);
        children.set(ref.frameRef, group);
      }
    }
    if (signal.aborted) return;
    withFrames = children.size > 0;
    if (withFrames) await indexFrames(frames, command, children, names, anchor, signal, roles.length > 0).catch(() => {});
    if (signal.aborted) return;
    const page = await pageIndex ?? await indexDocument(frames, main, token);
    loadingUrl = page.loadingUrl;
    const missing = roles.some(role => !takeRole(page.counts, role));
    if (missing || page.focusHost) await indexClosedRoots(frames, main, token, signal, !missing).catch(() => {});
  };
  return { bind, review };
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
  const [page, identity] = await Promise.all([
    connect(command, url),
    typeof action === "object" && ref ? inspect().catch((error: unknown) => ({ error })) : null,
  ]);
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
    if (identity && "error" in identity) throw identity.error;
    const [[id, box, owner]] = await Promise.all([
      identity ?? inspect(),
      session.send("Page.enable"),
      click && session.send("Page.setLifecycleEventsEnabled", { enabled: true }),
    ]);
    const embedded = typeof action === "object" && !ref?.inFrame ? prepareEmbedded(frames).catch((error: unknown) => ({ error })) : null;
    const deadline = Date.now() + 300;
    let handle: NodeHandle;
    if (ref) {
      if (!id?.success || id.data?.origin !== url || !box?.success || !box.data) return unverified();
      const { x, y, width, height } = box.data;
      if (owner && (!owner.success || !owner.data)) return unverified();
      const match = await matchingNode(frames, ref, id.data.value, { x, y, width, height }, owner?.data ?? undefined, typeof action === "object");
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
