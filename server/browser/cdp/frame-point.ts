import { DriverError, messageOf } from "./errors.ts";
import { callOnNode, valueInWorld } from "./evaluate.ts";
import type { FrameTree } from "./frames.ts";
import type { Point } from "./input.ts";

export function covered(covering: string): DriverError {
  return new DriverError("covered", `The element is covered by ${covering}, which would get the click.`, { covering });
}

type Quad = [number, number, number, number, number, number, number, number];

function projection(content: Quad) {
  const [x, y, rx, ry, dx, dy, bx, by] = content;
  const det = (dx - rx) * (dy - by) - (dx - bx) * (dy - ry);
  if (Math.abs(det) < 1e-6) throw covered("a collapsed frame");
  const px = rx + bx - x - dx, py = ry + by - y - dy;
  const g = (px * (dy - by) - py * (dx - bx)) / det;
  const h = (py * (dx - rx) - px * (dy - ry)) / det;
  const a = rx * (1 + g) - x, b = bx * (1 + h) - x;
  const c = ry * (1 + g) - y, d = by * (1 + h) - y;
  return {
    toParent(u: number, v: number): Point {
      const scale = 1 + g * u + h * v;
      if (scale <= 0) throw covered("a folded frame");
      return { x: (x + a * u + b * v) / scale, y: (y + c * u + d * v) / scale };
    },
    toChild(point: Point, width: number, height: number): Point {
      const p = a - g * point.x, q = b - h * point.x;
      const r = c - g * point.y, s = d - h * point.y;
      const det = p * s - q * r;
      if (Math.abs(det) < 1e-6) throw covered("a collapsed frame");
      const dx = point.x - x, dy = point.y - y;
      return { x: width * (dx * s - dy * q) / det, y: height * (dy * p - dx * r) / det };
    },
  };
}

interface ProjectedPoint extends Point { moved?: Point }
export interface FramePoint { point: ProjectedPoint; local: Point; roots?: Map<string, ProjectedPoint> }

export async function parentPoint(frames: FrameTree, frameId: string, hit: FramePoint) {
  if (frameId === frames.mainFrameId) return hit.point;
  const frame = frames.get(frameId);
  const root = frame && frames.rootOf(frame.session);
  if (!frame || !root) throw new DriverError("not-found", "The frame is gone.");
  const point = root === frames.mainFrameId ? hit.point : hit.roots?.get(root);
  if (!point) throw covered("a changed frame");
  if (frameId === root) return point;
  // Chrome 151 and 159 return local frame quads relative to the renderer root. Mouse events are local to each document.
  const { session } = frame;
  const [{ model }, [width, height]] = await Promise.all([
    session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId })
      .then(({ backendNodeId }) => session.send<{ model: { content: Quad } }>("DOM.getBoxModel", { backendNodeId })),
    valueInWorld<[number, number]>(frames, frameId, "[innerWidth, innerHeight]"),
  ]);
  const transform = projection(model.content);
  const local = transform.toChild(point, width, height);
  return point.moved ? { ...local, moved: transform.toChild(point.moved, width, height) } : local;
}

function renderer(frames: FrameTree, frameId: string) {
  const frame = frames.get(frameId);
  const parent = frame?.parentId ? frames.get(frame.parentId) : null;
  if (!parent || !frame) throw new DriverError("not-found", "The frame is gone.");
  const { session } = parent;
  const root = frames.rootOf(session);
  if (!root) throw new DriverError("not-found", "The frame is gone.");
  return { session, root, frameId, frame, parent };
}

async function layerOf(frames: FrameTree, step: ReturnType<typeof renderer>) {
  const { session, root, frameId, frame, parent } = step;
  const [{ backendNodeId, model }, [scrollX, scrollY, outerWidth, outerHeight]] = await Promise.all([
    session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId }).then(async ({ backendNodeId }) => {
      const { model } = await session.send<{ model: { content: Quad } }>("DOM.getBoxModel", { backendNodeId });
      return { backendNodeId, model };
    }),
    valueInWorld<[number, number, number, number]>(frames, root, "[scrollX, scrollY, innerWidth, innerHeight]"),
  ]);
  const transform = projection(model.content);
  const location = (candidate: FramePoint) => root === frames.mainFrameId ? candidate.point : candidate.roots!.get(root)!;
  return {
    width: outerWidth, height: outerHeight,
    map(inside: FramePoint, width: number, height: number, preferred?: Point): FramePoint[] {
      let point: ProjectedPoint = transform.toParent(inside.point.x / width, inside.point.y / height);
      if (preferred && root === frames.mainFrameId && Math.abs(point.x - preferred.x) < .5 && Math.abs(point.y - preferred.y) < .5) point = preferred;
      if (!(point.x >= 0 && point.y >= 0 && point.x < outerWidth && point.y < outerHeight)) return [];
      // Chrome 151 and 159 can round frame origins differently during hit testing and input across renderers.
      if (root !== frames.mainFrameId && inside.point.moved) {
        const moved = inside.point.moved;
        point = { ...point, moved: transform.toParent(moved.x / width, moved.y / height) };
      }
      const roots = root === frames.mainFrameId ? inside.roots : new Map(inside.roots).set(root, point);
      return [{ point, local: inside.local, roots }];
    },
    filter(candidates: FramePoint[]) {
      if (parent.id !== root) return;
      return callOnNode<boolean[]>(frames, { session, frameId: root, backendNodeId }, `function (points) {
        const root = this.getRootNode();
        return points.map(({ x, y }) => root.elementFromPoint(x, y) === this);
      }`, [candidates.map(location)], { readOnly: true });
    },
    async hit(candidate: FramePoint) {
      const point = location(candidate);
      const hit = await session.send<{ frameId: string; backendNodeId: number }>("DOM.getNodeForLocation", {
        x: Math.round(point.x + scrollX), y: Math.round(point.y + scrollY), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false,
      }).catch((error: unknown) => {
        if (/No node found at given location/i.test(messageOf(error))) return null;
        throw error;
      });
      // Chrome 151 and 159 report a local subframe's hit node, but the owner iframe for a remote renderer.
      return hit && (session === frame.session ? hit.frameId === frameId : hit.backendNodeId === backendNodeId);
    },
  };
}

export async function throughFrame(frames: FrameTree, frameId: string, points: FramePoint[], width: number, height: number, hitTest: boolean, preferred?: Point): Promise<FramePoint> {
  const path: ReturnType<typeof renderer>[] = [];
  for (let id = frameId; id !== frames.mainFrameId;) {
    const step = renderer(frames, id);
    if (path.some(item => item.frameId === id)) throw covered("a changed frame");
    path.push(step);
    id = step.root;
  }
  const layers = await Promise.all(path.map(step => layerOf(frames, step)));
  for (const layer of layers) {
    points = points.flatMap(candidate => layer.map(candidate, width, height, preferred));
    width = layer.width;
    height = layer.height;
  }
  let filters: (boolean[] | undefined)[] = [];
  for (const [i, candidate] of points.entries()) {
    if (!hitTest) return candidate;
    if (i === 1 && points.length > 3) filters = await Promise.all(layers.map(layer => layer.filter(points)));
    if (filters.some(mask => mask && !mask[i])) continue;
    if ((await Promise.all(layers.map(layer => layer.hit(candidate)))).every(Boolean)) return candidate;
  }
  throw covered("another element over the frame");
}
