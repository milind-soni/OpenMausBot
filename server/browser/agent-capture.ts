import { axNodes, FRAME_LIMIT, frameTargets, OWNER_LIMIT } from "./agent-frames.ts";
import type { CdpSession } from "./cdp/connection.ts";
import {
  ACTION_DETAILS, ACTION_SELECTOR, FIELD_BINDING, FIELD_LABEL, FIELD_ROLES, FIELD_SELECTOR, SNAPSHOT_INDEX as INDEX, VISIBLE_CONTROL,
} from "./cdp/controls.ts";
import { DriverError } from "./cdp/errors.ts";
import { resolveInWorld, valueInWorld } from "./cdp/evaluate.ts";
import type { FrameTree } from "./cdp/frames.ts";

const HIDDEN = '[inert],[aria-hidden="true" i]';
export const VISIBLE_ACTION = `element => {
  if (!(${VISIBLE_CONTROL})(element) || element.closest('${HIDDEN}')) return null;
  return (${ACTION_DETAILS})(element);
}`;
export const controlKey = (role: string, name: string) => JSON.stringify([role.toLowerCase(), name.trim().replace(/\s+/gu, " ")]);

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

export async function indexClosedRoots(frames: FrameTree, frameId: string, token: string, signal: AbortSignal, focusedOnly: boolean, roots: number[] = []) {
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
    const regular = 512;
    let limit = document.defaultView === window.top ? 2048 : regular;
    let remaining = 256 * 1024;
    const remember = (role, name) => {
      if (!actions || actions.length >= limit) return;
      const key = JSON.stringify([role, name]);
      remaining -= key.length;
      if (remaining < 0) limit = regular;
      if (actions.length < limit) actions.push(key);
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
            if (actions.length >= limit) break;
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

export function indexDocument(frames: FrameTree, frameId: string, token: string, firstToken?: string) {
  return valueInWorld<{ loadingUrl: string | null; counts: Record<string, number>; focusHost: boolean; frames: number; actions: string[] | null }>(frames, frameId, `(${CAPTURE_DOCUMENT})(document, ${JSON.stringify(token)}, undefined, ${JSON.stringify(firstToken)})`, { readOnly: false });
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

export interface FrameBox {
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

export async function indexFrameOwners(frames: FrameTree, parentId: string, token: string, includePage: boolean, firstToken?: string): Promise<FrameBox[]> {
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

export async function indexIsolatedFrame(frames: FrameTree, session: CdpSession, frameId: string, token: string, refs: readonly { role: string; name: string }[], firstToken?: string) {
  const wanted = new Set(refs.map(ref => controlKey(ref.role, ref.name)));
  void frames.world(frameId).catch(() => {});
  const nodes = await axNodes(session, frameId).catch(() => []);
  const targets = nodes.flatMap(node => {
    if (node.ignored || !node.backendDOMNodeId) return [];
    const role = node.role?.value?.toLowerCase() ?? "";
    return wanted.has(controlKey(role, node.name?.value ?? "")) ? [node.backendDOMNodeId] : [];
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

export async function inspectFrame(frames: FrameTree, frameId: string, token: string) {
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

export async function prepareFrames(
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
