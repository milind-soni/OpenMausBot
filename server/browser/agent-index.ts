import { randomUUID } from "node:crypto";
import {
  controlKey, type FrameBox, indexClosedRoots, indexDocument, indexFrameOwners, indexIsolatedFrame, inspectFrame, prepareFrames,
} from "./agent-capture.ts";
import { FRAME_LIMIT, frameOwners, frameTargets, OWNER_LIMIT } from "./agent-frames.ts";
import type { OpeningCheck } from "./agent-page.ts";
import { attach, connect, type AgentCommand } from "./agent-tab.ts";
import { ACTION_ROLES, FIELD_ROLES } from "./cdp/controls.ts";
import { FrameTree } from "./cdp/frames.ts";

type SnapshotAnchor = { tab: string; loader: string; token: string; path?: number[] };

export interface NativeRef {
  role: string;
  name: string;
  inFrame: boolean;
  frameRef?: string;
  repeated?: boolean;
  anchor?: SnapshotAnchor;
  fieldAnchor?: SnapshotAnchor;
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

function controlName(ref: NativeRef) {
  const role = ref.role.toLowerCase();
  if (FIELD_ROLES.has(role)) return controlKey("field", ref.name);
  return ACTION_ROLES.has(role) ? controlKey(role, ref.name) : undefined;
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
  if (!groups.size || groups.size > OWNER_LIMIT || (anchor.path?.length ?? 0) >= FRAME_LIMIT) return;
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
  const known = boxes.length >= groups.size && [...groups].every(([id, refs]) =>
    boxes.some(box => (box.name && box.name === names.get(id)) ||
      (refs.length && refs.every(ref => {
        const label = controlName(ref);
        return label && box.actions?.includes(label);
      }))));
  const owners = known ? boxes.map(b => b.owner) : await frameOwners(frames, parentId);
  if (!owners.length || signal.aborted) return;
  const byName = new Map(boxes.map(box => [box.name, box.owner]));
  const named = known && byName.size === boxes.length && byName.size === names.size && !byName.has("") &&
    new Set(names.values()).size === names.size && [...names.values()].every(name => byName.has(name));
  let remaining = FRAME_LIMIT;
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
    const open = async () => {
      if (captured?.target) return captured.target;
      if (!remaining) return;
      remaining--;
      return (await frameTargets(frames, selected, known ? undefined : box, parentId))[0];
    };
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
    const named = new Map<string, NativeRef>();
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
      const key = (ref.frameRef ?? "") + controlKey(role, ref.name);
      const first = named.get(key);
      if (first) {
        first.repeated = true;
        ref.repeated = true;
      } else named.set(key, ref);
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
