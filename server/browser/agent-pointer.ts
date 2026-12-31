import { randomUUID } from "node:crypto";
import { confirmToggle, needsToggle, untilDialog } from "./cdp/actions.ts";
import { Dialogs } from "./cdp/dialogs.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { ACTION_DETAILS, ACTION_ROLE, ACTION_ROLES, ACTION_SELECTOR, BUTTON_SELECTOR, CHOICE_SELECTOR, CONTROL_SELECTOR, FIELD_BINDING, FIELD_LABEL, FIELD_ROLES, FIELD_SELECTOR, SNAPSHOT_FOR, SNAPSHOT_INDEX as INDEX, VISIBLE_CONTROL } from "./cdp/controls.ts";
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

type SnapshotAnchor = { tab: string; loader: string; token: string; path?: number[] };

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
const OWNER_LIMIT = 48;

async function frameOwners(frames: FrameTree, frameId = frames.mainFrameId) {
  const parent = frames.get(frameId);
  if (!parent) return [];
  const owners = (await axNodes(parent.session, frameId)).flatMap(node =>
    !node.ignored && node.role?.value === "Iframe" && node.backendDOMNodeId ? [node.backendDOMNodeId] : []);
  return owners.length > FRAME_LIMIT ? [] : owners;
}

async function frameTargets(frames: FrameTree, owners: number[], ownerBox?: Record<string, unknown>, parentId = frames.mainFrameId) {
  const parent = frames.get(parentId);
  if (!parent) return [];
  const { session } = parent;
  const rect = ownerBox && { x: ownerBox.x, y: ownerBox.y, width: ownerBox.width, height: ownerBox.height };
  const match = rect ? await Promise.all(owners.map(backendNodeId =>
    callOnNode<boolean>(frames, { session, frameId: parentId, backendNodeId }, SAME_RECT, [rect], { readOnly: true }))) : null;
  const selected = match ? owners.filter((_, i) => match[i]) : owners;
  if (ownerBox && selected.length !== 1) return [];
  return Promise.all(selected.map(async (backendNodeId) => {
    const { node } = await session.send<{ node: { frameId: string } }>("DOM.describeNode", { backendNodeId });
    const frameId = node.frameId;
    if (!frameId) throw new Error("The frame closed.");
    if (!frames.get(frameId)) {
      const child = await attach(session.connection, frameId);
      if (child.tree.frame.id !== frameId || child.tree.frame.parentId !== parentId) throw new Error("The frame changed.");
      frames.watch(child.session, frameId);
      frames.adopt(child.tree, child.session);
    }
    const target = frames.get(frameId);
    if (!target || target.parentId !== parentId) throw new Error("The frame changed.");
    return { frameId, session: target.session, frameOwner: backendNodeId };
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
    key(n.role?.value ?? "", n.name?.value ?? "") === key(ref.role, ref.name)) ? node : null;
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

type Host = { value?: { shadowRoot?: { value?: { mode?: string; backendNodeId?: number } } } };

// Chrome 151 exposes a host's shadow root ID in the shallow serialization, even for a closed root.
function closedRoots(hosts: Host[]) {
  return hosts.flatMap(host => {
    const root = host.value?.shadowRoot?.value;
    return root?.mode === "closed" && root.backendNodeId ? [root.backendNodeId] : [];
  });
}

async function indexClosedRoots(frames: FrameTree, frameId: string, token: string, signal: AbortSignal, focusedOnly: boolean, roots: number[] = []) {
  const objectGroup = "omb-roots-" + token + "-" + frameId;
  await frames.inWorld(frameId, async (session, contextId) => {
    const pending = [...roots];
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
        pending.push(...closedRoots(result.deepSerializedValue?.value ?? []));
      } while (pending.length && !signal.aborted);
    } finally {
      void session.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  });
}

const CAPTURE_DOCUMENT = `function capture(document, token, hosts, firstToken, queue) {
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
    const actions = hosts || firstToken ? [] : null;
    const remember = (role, name) => {
      if (actions && actions.length < 512) actions.push(JSON.stringify([role, name]));
    };
    const canHost = ${CAN_HOST};
    const fieldName = ${FIELD_LABEL};
    const count = (element, role, amount = 1) => {
      if (modal && !modal.contains(element)) return;
      counts[role] = (counts[role] || 0) + amount;
      if (actions && role === "field") remember(role, fieldName(element));
    };
    let frames = 0;
    const fieldRoles = new Set(${JSON.stringify([...FIELD_ROLES])});
    const collected = new WeakSet();
    const collect = root => {
      if (collected.has(root)) return;
      collected.add(root);
      for (const element of root.querySelectorAll("select,input,textarea,[contenteditable],:is(div,span)[role=textbox i]")) {
        if (element.localName === "select") {
          if (!element.checkVisibility({ visibilityProperty: true }) || element.closest('${HIDDEN}')) continue;
          count(element, "option", element.options.length);
          if (actions) for (const option of element.options) {
            if (actions.length >= 512) break;
            remember("option", option.label);
          }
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
        if (node.localName === "iframe" && node.checkVisibility({ visibilityProperty: true }) && !node.closest('${HIDDEN}')) {
          frames++;
          if (queue && queue.length < ${OWNER_LIMIT}) queue.push(node);
        }
        if (hosts && hosts.length < 64 && !node.shadowRoot &&
            (hosts.length < 32 || node.id || !node.hasChildNodes() || node.localName.includes("-")) && canHost(node)) {
          hosts.push(node);
        }
        if (node.shadowRoot && !node.closest('${HIDDEN}')) collect(node.shadowRoot);
      }
      for (const element of root.querySelectorAll('${ACTION_SELECTOR}')) {
        const details = describe(element);
        if (!details) continue;
        records.set(element, details.identity);
        const role = details.role.toLowerCase();
        remember(role, details.name);
        count(element, role);
      }
    };
    collect(document);
    hosts = undefined;
    queue = undefined;
    const focusHost = focus && focus !== document.body && !focus.shadowRoot && !focus.isContentEditable &&
      canHost(focus) ? new WeakRef(focus) : undefined;
    const summary = { loadingUrl: document.readyState === "complete" ? null : location.href, counts, focusHost: !!focusHost, frames, actions };
    const first = firstToken && current?.token === firstToken ? current : undefined;
    document.defaultView[${INDEX}] = { token, nodes, records, fields, replacements, collect, focusHost, summary, first };
    return summary;
  }`;

function indexDocument(frames: FrameTree, frameId: string, token: string, firstToken?: string) {
  return valueInWorld<{ loadingUrl: string | null; counts: Record<string, number>; focusHost: boolean; frames: number; actions: string[] | null }>(frames, frameId, `(${CAPTURE_DOCUMENT})(document, ${JSON.stringify(token)}, undefined, ${JSON.stringify(firstToken)})`, { readOnly: false });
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
const FRAME_ROWS = `function (queue, capture, token, firstToken) {
  const owners = [];
  for (const frame of queue) {
    const { x, y, width, height } = frame.getBoundingClientRect();
    const name = frame.hasAttribute("aria-labelledby") ? "" : (frame.getAttribute("aria-label") || frame.title).trim().replace(/\\s+/g, " ");
    let counts, actions, frames;
    const hosts = [];
    try {
      const child = frame.contentDocument;
      if (child && !frame.hasAttribute("sandbox") && location.origin !== "null" &&
          (child.location.origin === location.origin || (child.location.protocol === "about:" && child.defaultView?.origin === location.origin))) {
        const captured = capture(child, token, hosts, firstToken);
        if (!captured.focusHost) ({ counts, actions, frames } = captured);
      }
    } catch {}
    owners.push([frame, JSON.stringify({ name, rect: [x, y, width, height], counts, actions, frames }), ...hosts]);
  }
  return owners;
}`;

const INDEX_FRAME_OWNERS = `function (token, includePage, firstToken) {
  const queue = [];
  const visit = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.localName === "iframe" && node.checkVisibility({ visibilityProperty: true }) && !node.closest('${HIDDEN}')) queue.push(node);
      if (node.shadowRoot && !node.closest('${HIDDEN}')) visit(node.shadowRoot);
    }
  };
  visit(document);
  if (queue.length > ${OWNER_LIMIT}) return [];
  const capture = ${CAPTURE_DOCUMENT};
  if (includePage || document.readyState !== "complete") capture(document, token);
  return (${FRAME_ROWS})(queue, capture, token, firstToken);
}`;

interface FrameBox {
  owner: number;
  name: string;
  rect: number[];
  counts?: Record<string, number>;
  actions?: string[] | null;
  frames?: number;
  roots: number[];
  children?: FrameBox[];
  target?: Awaited<ReturnType<typeof frameTargets>>[number];
}

type OwnerRow = { value?: [{ value?: { backendNodeId?: number } }, { value?: string }, ...Host[]] };

function frameBoxes(rows: OwnerRow[]): FrameBox[] {
  type Description = Pick<FrameBox, "name" | "rect" | "counts" | "actions" | "frames">;
  return rows.flatMap(({ value }) => {
    const owner = value?.[0].value?.backendNodeId;
    const text = value?.[1]?.value;
    if (!value || !owner || !text) return [];
    const [, , ...hosts] = value;
    return [{ owner, ...JSON.parse(text) as Description, roots: closedRoots(hosts) }];
  });
}

async function indexFrameOwners(frames: FrameTree, parentId: string, token: string, includePage: boolean, firstToken?: string): Promise<FrameBox[]> {
  return frames.inWorld(parentId, async (session, executionContextId) => {
    const { result } = await session.send<{ result: { objectId?: string; deepSerializedValue?: { value?: OwnerRow[] } } }>("Runtime.callFunctionOn", {
      executionContextId, functionDeclaration: INDEX_FRAME_OWNERS, arguments: [{ value: token }, { value: includePage }, { value: firstToken }],
      serializationOptions: { serialization: "deep", maxDepth: 3, additionalParameters: { maxNodeDepth: 0 } },
    });
    if (result.objectId) void session.send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
    return frameBoxes(result.deepSerializedValue?.value ?? []);
  });
}

const CAPTURE_FRAME = `function (token, firstToken, ...nodes) {
  const page = (${CAPTURE_DOCUMENT})(document, token, undefined, firstToken);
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

async function indexIsolatedFrame(frames: FrameTree, session: CdpSession, frameId: string, token: string, refs: NativeRef[], firstToken?: string) {
  const wanted = new Set(refs.map(ref => key(ref.role, ref.name)));
  void frames.world(frameId).catch(() => {});
  const nodes = await axNodes(session, frameId).catch(() => []);
  const targets = nodes.flatMap(node => {
    if (node.ignored || !node.backendDOMNodeId) return [];
    const role = node.role?.value?.toLowerCase() ?? "";
    return wanted.has(key(role, node.name?.value ?? "")) ? [node.backendDOMNodeId] : [];
  });
  if (!targets.length || targets.length > 12) return indexDocument(frames, frameId, token, firstToken);
  return frames.inWorld(frameId, async (active, contextId) => {
    const objectGroup = "omb-frame-" + token + "-" + frameId;
    try {
      const resolved = await Promise.all(targets.map(id => resolveInWorld(active, id, contextId, objectGroup).catch(() => null)));
      const args = resolved.flatMap(objectId => objectId ? [{ objectId }] : []);
      const { result } = await active.send<{ result: { value?: { counts: Record<string, number>; focusHost: boolean; actions: string[] | null } } }>("Runtime.callFunctionOn", {
        executionContextId: contextId, objectGroup, functionDeclaration: CAPTURE_FRAME,
        arguments: [{ value: token }, { value: firstToken }, ...args], returnByValue: true,
      });
      if (!result.value) throw new DriverError("execution", "The frame could not be indexed.");
      return result.value;
    } finally {
      void active.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  });
}

const PREPARE_FRAME = `function (token) {
  const hosts = [];
  const queue = [];
  const capture = ${CAPTURE_DOCUMENT};
  const page = capture(document, token, hosts, undefined, queue);
  const owners = !page.loadingUrl && page.frames && page.frames <= ${OWNER_LIMIT}
    ? (${FRAME_ROWS})(queue, capture, token) : [];
  return [JSON.stringify(page), hosts, ...owners];
}`;

async function inspectFrame(frames: FrameTree, frameId: string, token: string) {
  type Page = Awaited<ReturnType<typeof indexDocument>>;
  type Preview = { objectId?: string; deepSerializedValue?: { value?: [{ value?: string }, { value?: Host[] }, ...OwnerRow[]] } };
  return frames.inWorld(frameId, async (session, contextId) => {
    const { result } = await session.send<{ result: Preview }>("Runtime.evaluate", {
      contextId, expression: `(${PREPARE_FRAME})(${JSON.stringify(token)})`,
      serializationOptions: { serialization: "deep", maxDepth: 3, additionalParameters: { maxNodeDepth: 0 } },
    });
    if (result.objectId) void session.send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
    const [page, hosts, ...owners] = result.deepSerializedValue?.value ?? [];
    if (!page?.value) throw new DriverError("execution", "The frame could not be indexed.");
    return { page: JSON.parse(page.value) as Page, roots: closedRoots(hosts?.value ?? []), boxes: frameBoxes(owners) };
  });
}

async function prepareFrames(
  frames: FrameTree, token: string, signal: AbortSignal, boxes: FrameBox[], parentId = frames.mainFrameId, budget = { left: FRAME_LIMIT },
): Promise<FrameBox[]> {
  const targets = boxes.filter(box => !box.counts || box.roots.length || box.frames);
  for (let start = 0; start < targets.length && budget.left && !signal.aborted; start += 2) {
    const batch = targets.slice(start, start + Math.min(2, budget.left));
    budget.left -= batch.length;
    await Promise.allSettled(batch.map(async box => {
      const [target] = await frameTargets(frames, [box.owner], undefined, parentId);
      if (!target || signal.aborted) return;
      box.target = target;
      const { frameId } = target;
      const preview = box.counts ? undefined : await inspectFrame(frames, frameId, token);
      const roots = preview?.roots ?? box.roots;
      let page = preview?.page;
      if (roots.length && !signal.aborted) {
        await indexClosedRoots(frames, frameId, token, signal, false, roots);
        page = await indexDocument(frames, frameId, token);
      }
      if (page && !page.focusHost) {
        box.counts = page.counts;
        box.actions = page.actions;
        box.frames = page.frames;
      }
      if (box.frames && budget.left && !signal.aborted) {
        const children = preview?.boxes ?? await indexFrameOwners(frames, frameId, token, false);
        box.children = await prepareFrames(frames, token, signal, children, frameId, budget);
      }
    }));
  }
  return boxes;
}

function controlName(ref: NativeRef) {
  const role = ref.role.toLowerCase();
  if (FIELD_ROLES.has(role)) return key("field", ref.name);
  return ACTION_ROLES.has(role) ? key(role, ref.name) : undefined;
}

function atPosition(rect: number[], box: Record<string, unknown>) {
  const actual = [box.x, box.y, box.width, box.height];
  return rect.every((val, i) => typeof val === "number" && typeof actual[i] === "number" && Math.abs(val - actual[i]) < .5);
}

async function frameObservation(
  boxes: FrameBox[], groups: Map<string, NativeRef[]>, names: Map<string, string>,
  position: (ref: string) => Promise<Record<string, unknown> | null>,
) {
  const observed = new Map<NativeRef, number[]>();
  let complete = boxes.length >= groups.size;
  const sources = boxes.map(box => ({ owner: box.owner, name: box.name, rect: box.rect, controls: new Set(box.actions) }));
  await Promise.all([...groups].map(async ([frame, refs]) => {
    if (!refs.length) return;
    const name = names.get(frame);
    const named = name ? sources.filter(box => box.name === name) : [];
    let frames = named.length === 1 ? named : sources;
    if (frames.length > 1) {
      const rect = await position(frame);
      if (rect) frames = frames.filter(box => atPosition(box.rect, rect));
    }
    for (const ref of refs) {
      const label = controlName(ref);
      if (!label) continue;
      const owners = frames.flatMap(box => box.controls.has(label) ? [box.owner] : []);
      if (owners.length) observed.set(ref, owners);
      else complete = false;
    }
  }));
  return { observed, complete };
}

interface FrameGroup {
  name: string;
  refs: NativeRef[];
  children: Map<string, FrameGroup>;
}

async function indexFrames(
  frames: FrameTree, command: AgentCommand, children: Map<string, FrameGroup>,
  anchor: SnapshotAnchor, signal: AbortSignal, includePage: boolean, prepared?: FrameBox[], parentId = frames.mainFrameId,
) {
  const groups = new Map<string, NativeRef[]>();
  const names = new Map<string, string>();
  for (const [id, entry] of children) {
    names.set(id, entry.name);
    if (entry.refs.length || entry.children.size) groups.set(id, entry.refs);
  }
  if (!groups.size || groups.size > FRAME_LIMIT || (anchor.path?.length ?? 0) >= FRAME_LIMIT) return;
  let boxes = prepared;
  const original = anchor;
  const positions = new Map<string, Promise<Record<string, unknown> | null>>();
  function position(ref: string) {
    const previous = positions.get(ref);
    if (previous) return previous;
    const read = command({ action: "boundingbox", selector: "@" + ref }).then(reply => reply.success ? reply.data : null).catch(() => null);
    positions.set(ref, read);
    return read;
  }
  const initial = boxes && await frameObservation(boxes, groups, names, position);
  const firstToken = initial && !initial.complete ? anchor.token : undefined;
  if (firstToken) {
    anchor = { ...anchor, token: randomUUID() };
    includePage = false;
    boxes = undefined;
  }
  // A new label can require another read. It must not authorize a replacement for an already observed control.
  function bind(refs: NativeRef[], frameOwner: number, token: string, actions?: string[] | null) {
    const child = { ...anchor, token, path: [...anchor.path ?? [], frameOwner] };
    const latest = firstToken ? new Set(actions) : null;
    for (const ref of refs) {
      const owners = initial?.observed.get(ref);
      if (firstToken && owners && !owners.includes(frameOwner)) continue;
      const label = latest && controlName(ref);
      const confirmed = label && latest?.has(label);
      bindAnchor(ref, firstToken && (owners || !confirmed) ? { ...child, token: firstToken } : child);
    }
  }
  boxes ??= await indexFrameOwners(frames, parentId, anchor.token, includePage, firstToken).catch(() => []);
  const known = boxes.length >= groups.size;
  const owners = known ? boxes.map(b => b.owner) : await frameOwners(frames, parentId);
  if (!owners.length || signal.aborted) return;
  const byName = new Map(boxes.map(box => [box.name, box.owner]));
  const named = known && byName.size === boxes.length && byName.size === names.size && !byName.has("") &&
    new Set(names.values()).size === names.size && [...names.values()].every(name => byName.has(name));
  await Promise.allSettled([...groups].map(async ([frameRef, refs]) => {
    const owner = named && byName.get(names.get(frameRef) ?? "");
    let box: Record<string, unknown> | undefined;
    if (!owner && (owners.length !== 1 || groups.size !== 1)) {
      box = await position(frameRef) ?? undefined;
      if (!box) return;
    }
    let selected = owner ? [owner] : owners;
    if (known && box) {
      const bounds = box;
      selected = boxes.flatMap(({ owner, rect }) => atPosition(rect, bounds) ? [owner] : []);
      if (selected.length !== 1) return;
    }
    const captured = known ? boxes.find(entry => entry.owner === selected[0]) : undefined;
    const descendants = children.get(frameRef)!.children;
    const open = async () => captured?.target ?? (await frameTargets(frames, selected, known ? undefined : box, parentId))[0];
    const targetFrame = descendants.size ? await open() : undefined;
    if (targetFrame && !signal.aborted) {
      const path = [...original.path ?? [], targetFrame.frameOwner];
      const earlier = prepared?.find(entry => entry.owner === targetFrame.frameOwner)?.children;
      await indexFrames(frames, command, descendants, { ...original, path }, signal, false, earlier, targetFrame.frameId);
    }
    if (!refs.length || signal.aborted) return;
    const roles = captured?.counts;
    const missingRole = roles && refs.some(ref => !takeRole(roles, ref.role.toLowerCase()));
    if (captured && roles && !missingRole) {
      bind(refs, captured.owner, anchor.token, captured.actions);
      return;
    }
    const target = targetFrame ?? await open();
    if (!target || signal.aborted) return;
    const { frameId, frameOwner } = target;
    const token = roles ? anchor.token : randomUUID();
    const page = roles ? null : await indexIsolatedFrame(frames, target.session, frameId, token, refs, firstToken);
    const missing = !page || refs.some(ref => !takeRole(page.counts, ref.role.toLowerCase()));
    let actions = page?.actions;
    if (!signal.aborted && (missing || page?.focusHost)) {
      await indexClosedRoots(frames, frameId, token, signal, !missing);
      if (firstToken) actions = (await indexDocument(frames, frameId, token)).actions;
    }
    bind(refs, frameOwner, token, actions);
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
  let withFrames: boolean | undefined;
  let pending: ReturnType<typeof prepareFrames> | undefined;
  const pageIndex = frames.world(main).then(async () => {
    if (withFrames !== undefined) return withFrames ? null : indexDocument(frames, main, token);
    const { page, roots, boxes } = await inspectFrame(frames, main, token);
    if (boxes.length && !signal.aborted) pending = prepareFrames(frames, token, signal, boxes);
    if (!roots.length || signal.aborted) return page;
    await indexClosedRoots(frames, main, token, signal, false, roots);
    return indexDocument(frames, main, token);
  }).catch(() => null);
  let loadingUrl: string | null = null;
  const review = async (check: OpeningCheck) => check(session, await frames.world(tree.frame.id), loadingUrl);
  const bind = async (refs: Iterable<[string, NativeRef]>) => {
    const anchor = { tab, loader, token };
    const children = new Map<string, FrameGroup>();
    const entries = new Map<string, FrameGroup>();
    const local: NativeRef[] = [];
    for (const [id, ref] of refs) {
      const role = ref.role.toLowerCase();
      const parent = ref.frameRef ? entries.get(ref.frameRef) : undefined;
      if (role === "iframe") {
        const group: FrameGroup = { name: ref.name, refs: [], children: new Map() };
        entries.set(id, group);
        if (!ref.inFrame) children.set(id, group);
        else parent?.children.set(id, group);
      }
      if (!ACTION_ROLES.has(role) && !FIELD_ROLES.has(role) && role !== "disclosuretriangle" && role !== "summary") continue;
      bindAnchor(ref, anchor);
      if (!ref.inFrame) {
        local.push(ref);
      } else {
        parent?.refs.push(ref);
      }
    }
    if (signal.aborted) return;
    withFrames = [...entries.values()].some(frame => frame.refs.length);
    const initial = await pageIndex;
    if (withFrames) await indexFrames(frames, command, children, anchor, signal, local.length > 0, await pending).catch(() => {});
    if (signal.aborted) return;
    let page = initial ?? await indexDocument(frames, main, token);
    loadingUrl = page.loadingUrl;
    const unseen = new Map<NativeRef, string>();
    if (page.actions && local.length) {
      const seen = new Set(page.actions);
      for (const ref of local) {
        const label = controlName(ref);
        if (label && !seen.has(label)) unseen.set(ref, label);
      }
    }
    if (signal.aborted) return;
    const current = unseen.size ? randomUUID() : token;
    if (unseen.size) page = await indexDocument(frames, main, current, token);
    const missing = local.some(ref => !takeRole(page.counts, ref.role.toLowerCase()));
    if (missing || page.focusHost) {
      await indexClosedRoots(frames, main, current, signal, !missing).catch(() => {});
      if (unseen.size) page = await indexDocument(frames, main, current);
    }
    if (unseen.size) {
      const confirmed = new Set(page.actions);
      for (const [ref, name] of unseen) if (confirmed.has(name)) bindAnchor(ref, { ...anchor, token: current });
    }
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
