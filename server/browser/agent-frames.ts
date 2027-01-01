import { attach } from "./agent-tab.ts";
import type { CdpSession } from "./cdp/connection.ts";
import { isGone } from "./cdp/errors.ts";
import { callOnNode } from "./cdp/evaluate.ts";
import { FrameTree } from "./cdp/frames.ts";

export interface AxNode {
  role?: { value?: string };
  name?: { value?: string };
  ignored?: boolean;
  backendDOMNodeId?: number;
}

export const axNodes = async (session: CdpSession, frameId: string) =>
  (await session.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree", { frameId })).nodes;

export const SAME_RECT = `function (box) {
  const rect = this.getBoundingClientRect();
  return this.isConnected && document.visibilityState === "visible" &&
    ["x", "y", "width", "height"].every(k => Number.isFinite(box[k]) && Math.abs(rect[k] - box[k]) < .5);
}`;

export const FRAME_LIMIT = 12;
export const OWNER_LIMIT = 48;

export async function frameOwners(frames: FrameTree, frameId = frames.mainFrameId) {
  const parent = frames.get(frameId);
  if (!parent) return [];
  const owners = (await axNodes(parent.session, frameId)).flatMap(node =>
    !node.ignored && node.role?.value === "Iframe" && node.backendDOMNodeId ? [node.backendDOMNodeId] : []);
  return owners.length > FRAME_LIMIT ? [] : owners;
}

export async function frameTargets(frames: FrameTree, owners: number[], ownerBox?: Record<string, unknown>, parentId = frames.mainFrameId) {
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
export async function attachEmbedded(frames: FrameTree) {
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

export async function prepareEmbedded(frames: FrameTree) {
  await attachEmbedded(frames);
  for (const frame of frames.all()) {
    if (frame.id !== frames.mainFrameId) void frames.world(frame.id).catch(() => {});
  }
}
