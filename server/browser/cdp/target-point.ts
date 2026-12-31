import { randomUUID } from "node:crypto";
import { actionCaption, ACTION_DETAILS, ACTION_LABEL, ACTION_SELECTOR, CONTENT_RECTS, CONTROL_SELECTOR, type AXName } from "./controls.ts";
import { DriverError, isGone, messageOf } from "./errors.ts";
import { callInWorld, callOnNode, valueInWorld } from "./evaluate.ts";
import type { FrameTree } from "./frames.ts";
import type { Point } from "./input.ts";
import type { NodeHandle } from "./refs.ts";

type Probe =
  | { problem: "gone" | "hidden" | "disabled" }
  | { problem: "moving"; remainingMs?: number }
  | { problem: "covered"; covering: string }
  | { points: Point[]; width: number; height: number; frameTime?: number; armed?: boolean; linkedButton?: boolean; hovered?: boolean; identity?: string; name?: string; role?: string; caption?: string; row?: string; url?: string; actionBinding?: string };

export interface PointerGuard {
  retryMove?: boolean;
  frameTime?: number;
  identity?: string | null;
  token?: string;
  intercept?: boolean;
  childFrames?: string[];
  local?: Point;
  scanFrame?: boolean;
}

const WATCH = "Symbol.for('omb.pointer.press')";

// Chrome can re-hit-test between the DOM probe and Input.dispatchMouseEvent. Only intercept the verified mouse press.
const WATCH_PRESS = `(token, point, permitted) => {
  const slot = ${WATCH};
  globalThis[slot]?.finish();
  const listeners = new AbortController();
  let started = false;
  let blocked = false;
  const finish = () => {
    listeners.abort();
    clearTimeout(timer);
    delete globalThis[slot];
    return blocked;
  };
  let timer = setTimeout(finish, 250);
  globalThis[slot] = { token, finish };
  const intercept = event => {
    if (!event.isTrusted) return;
    if (started && event.type === "pointerdown") return listeners.abort();
    if (event.button !== 0 || Math.abs(event.clientX - point.x) > 1 || Math.abs(event.clientY - point.y) > 1) return;
    if (event.type === "pointerdown") {
      if (event.pointerType !== "mouse") {
        listeners.abort();
        return;
      }
      started = true;
      clearTimeout(timer);
      timer = setTimeout(finish, 15_000);
      if (!permitted(event, true)) blocked = "press";
    } else if (!started) return;
    else if (!blocked && (event.type === "pointerup" || event.type === "click") && !permitted(event, false)) {
      blocked = "release";
    }
    if (event.type === "click") listeners.abort();
    if (!blocked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    addEventListener(type, intercept, { capture: true, passive: false, signal: listeners.signal });
  }
}`;

export async function checkPress(frames: FrameTree, guard: PointerGuard): Promise<void> {
  if (!guard.token) return;
  const token = guard.token;
  delete guard.token;
  const finish = (frameId: string) => valueInWorld<false | "press" | "release">(frames, frameId, `(() => {
    const press = globalThis[${WATCH}];
    return press?.token === ${JSON.stringify(token)} && press.finish();
  })()`, { readOnly: false }).catch((error: unknown) => {
    if (isGone(error) || (error instanceof DriverError && error.code === "not-found")) return false;
    throw error;
  });
  const results = await Promise.all([frames.mainFrameId, ...(guard.childFrames ?? [])].map(finish));
  if (results.includes("release")) throw new DriverError("stale-ref", "The target changed after pointerdown. The press may have taken effect. Check the page before retrying.");
  if (results.includes("press")) throw new DriverError("stale-ref", "The target changed at pointerdown. The click was blocked. Take a fresh snapshot.");
}

const HOVER = "Symbol.for('omb.pointer.hover')";

const WATCH_HOVER = `(token, receives) => {
  const slot = ${HOVER};
  globalThis[slot]?.finish();
  const listeners = new AbortController();
  let seen = false;
  const finish = () => {
    listeners.abort();
    clearTimeout(timer);
    delete globalThis[slot];
    return seen;
  };
  const timer = setTimeout(finish, 750);
  globalThis[slot] = { token, finish };
  const observe = event => {
    if (!event.isTrusted || event.pointerType !== "mouse" || !receives(event)) return;
    seen = true;
    listeners.abort();
  };
  for (const type of ["pointerover", "pointermove"]) {
    addEventListener(type, observe, { capture: true, passive: true, signal: listeners.signal });
  }
}`;

export async function hoverDelivered(frames: FrameTree, handle: NodeHandle, guard: PointerGuard): Promise<boolean> {
  if (!guard.token) return true;
  const token = guard.token;
  delete guard.token;
  return valueInWorld<boolean>(frames, handle.frameId, `(() => {
    const hover = globalThis[${HOVER}];
    return hover?.token === ${JSON.stringify(token)} && hover.finish();
  })()`, { readOnly: false });
}

const PROBE = `async function (wantEnabled, hitTest, inFrame, waitForStable, preferred, token, frameTime, identity, scanFrame) {
  if (!this.isConnected) return { problem: "gone" };
  const control = '${CONTROL_SELECTOR}';
  const labelable = this.matches("input[type=checkbox], input[type=radio]");
  const rects = () => {
    const boxes = Array.from(this.getClientRects());
    if (!boxes.length && !labelable && this.matches(control)) return (${CONTENT_RECTS})(this);
    if (labelable) for (const label of this.labels || []) boxes.push(...label.getClientRects());
    return boxes.filter(r => r.width * r.height > .99);
  };
  let boxes = rects();
  if (!boxes.length) return { problem: "hidden" };
  const root = this.getRootNode();
  const parent = node => {
    if (node.assignedSlot) return node.assignedSlot;
    if (root.mode === "closed" && node.parentNode === root.host) {
      for (const slot of root.querySelectorAll("slot")) if (slot.assignedNodes().includes(node)) return slot;
    }
    return node.parentNode || node.host;
  };
  const disabled = () => this.disabled === true || this.matches(":disabled") ||
    this.closest("[aria-disabled]")?.getAttribute("aria-disabled")?.toLowerCase() === "true";
  const initialBoxes = boxes;
  const sameBoxes = (before, threshold) => before.length === boxes.length && boxes.every((box, i) =>
    ["left", "top", "right", "bottom"].every(k => Math.abs(box[k] - before[i][k]) < threshold));
  const pendingMotion = () => {
    for (let node = this; node; node = parent(node)) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      for (const animation of node.getAnimations()) {
        const effect = animation.effect;
        const timing = effect?.getComputedTiming();
        if (animation.playState !== "running" || !Number.isFinite(timing?.endTime)) continue;
        const keys = effect.getKeyframes();
        const affects = properties => keys.some(frame => properties.some(name => Object.hasOwn(frame, name)));
        if (affects(["transform", "translate", "rotate", "scale", "left", "top", "right", "bottom"])) return animation;
        if (!affects(["width", "height",
          "marginTop", "marginRight", "marginBottom", "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
          "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
          "rowGap", "columnGap", "gridTemplateRows", "gridTemplateColumns", "textIndent"])) continue;
        const starting = animation.pending || animation.currentTime < timing.delay + 50;
        const stepped = keys.length > 2 || [timing, ...keys].some(key => key.easing.startsWith("steps"));
        if (starting || stepped || !sameBoxes(initialBoxes, .01)) return animation;
      }
    }
  };
  const missedFrame = inFrame && preferred && wantEnabled && !document.documentElement.matches(":is(*):hover");
  if (waitForStable && !missedFrame) {
    const frame = () => new Promise(resolve => {
      const timer = setTimeout(resolve, 50);
      requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
    });
    for (let attempt = 0; ; attempt++) {
      const before = boxes;
      if (preferred && !attempt) {
        const repainted = frameTime != null && document.timeline.currentTime > frameTime &&
          this.matches(":is(*):hover") && (inFrame || boxes.some(r => preferred.x >= r.left && preferred.x < r.right &&
            preferred.y >= r.top && preferred.y < r.bottom)) && !document.getAnimations().length;
        await Promise.all([repainted ? null : frame(), new Promise(resolve => setTimeout(resolve, 4))]);
      } else await frame();
      if (!this.isConnected) return { problem: "gone" };
      boxes = rects();
      if (!boxes.length) return { problem: "hidden" };
      const still = sameBoxes(before, .5);
      const motion = preferred && wantEnabled && (still || attempt >= 8) && pendingMotion();
      if (still && !motion) break;
      if (!preferred || attempt >= (motion ? 8 : 9)) {
        if (motion && disabled()) return { problem: "disabled" };
        const remainingMs = motion && motion.playbackRate > 0 && Number.isFinite(motion.currentTime)
          ? (motion.effect.getComputedTiming().endTime - motion.currentTime) / motion.playbackRate : undefined;
        return { problem: "moving", remainingMs };
      }
    }
  }
  if (wantEnabled && disabled()) return { problem: "disabled" };
  const positionMatters = this.matches('input[type=range],input[type=image],[role=slider],canvas,video,audio,iframe,img[usemap]');
  const candidates = boxes.map(r => {
    if (positionMatters) return { left: r.left, top: r.top, w: r.width, h: r.height };
    const left = Math.max(0, r.left), top = Math.max(0, r.top);
    return { left, top, w: Math.min(innerWidth, r.right) - left, h: Math.min(innerHeight, r.bottom) - top };
  }).filter(r => r.w > 0 && r.h > 0);
  if (!labelable) candidates.sort((a, b) => b.w * b.h - a.w * a.h);
  const actionLabel = ${ACTION_LABEL};
  let linkedButton;
  const acceptsChild = child => {
    if (!wantEnabled || this.control === child) return true;
    if (this.matches('[role="combobox"]') && child.matches('input,[role=textbox]')) return true;
    if (this.matches(control)) {
      if (!this.matches("a[href]") || !child.matches("button")) return false;
      if (child.matches(':disabled,[aria-disabled="true" i],[onclick],[popovertarget],[commandfor],[aria-controls],[aria-pressed],[aria-expanded]') ||
          (child.form && child.type !== "button")) return false;
      if (actionLabel(child).name !== actionLabel(this).name) return false;
      linkedButton = child;
    }
    const a = this.getBoundingClientRect(), b = child.getBoundingClientRect();
    return a.width > 0 && a.height > 0 && b.left <= a.left + 1 && b.top <= a.top + 1 && b.right >= a.right - 1 && b.bottom >= a.bottom - 1;
  };
  const receives = hit => {
    linkedButton = undefined;
    if (hit && !this.matches(control) && this.closest(control) === hit && getComputedStyle(this).pointerEvents === "none") return true;
    for (let node = hit; node; node = parent(node)) {
      if (node === this) {
        const label = wantEnabled && this.closest("label");
        if (!label || label === this || !label.control || label.control === this) return true;
        if (!this.matches(control) || this.matches("a[href],button,input,select,textarea,summary,iframe,audio[controls],video[controls]")) return true;
        const field = label.control;
        if (field.localName !== "input" || field.matches(':disabled,[aria-disabled="true" i]')) return false;
        const role = this.getAttribute("role")?.trim().toLowerCase();
        if (field.type === "radio" ? role !== "radio" : field.type !== "checkbox" || (role !== "checkbox" && role !== "switch")) return false;
        const name = actionLabel(this).name;
        return !!name && actionLabel(field).name === name;
      }
      if (labelable && node.control === this) return true;
      if (wantEnabled && node.localName === "label" && node.control && node.control !== this) return false;
      if (node.matches?.(control) && !acceptsChild(node)) return false;
    }
    return false;
  };
  let covering, lastMiss;
  const result = { points: [], width: innerWidth, height: innerHeight, frameTime: document.timeline.currentTime };
  const actionDetails = pressed => {
    if (!hitTest || !wantEnabled) return {};
    const action = this.closest('${ACTION_SELECTOR}');
    if (!action) return { role: labelable ? this.type : undefined };
    const details = (${ACTION_DETAILS})(action, pressed);
    if (action !== this) delete details.name;
    return details;
  };
  Object.assign(result, actionDetails());
  if (inFrame && preferred && wantEnabled) {
    const path = root.querySelectorAll(":is(*):hover");
    result.hovered = !missedFrame && !!path.length && receives(path[path.length - 1]);
  }
  const add = (x, y) => {
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    if (hitTest) {
      let hit = root.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (hit && hit === lastMiss) return false;
      if (!receives(hit)) { lastMiss = hit; covering ||= hit; return false; }
    }
    if (token && !result.armed) {
      const received = event => {
        const hit = event.composedPath()[0];
        if (receives(hit)) return true;
        for (let scope = root; scope.host; scope = scope.host.getRootNode()) {
          if (scope.mode === "closed" && hit === scope.host) return receives(root.elementFromPoint(event.clientX, event.clientY));
        }
        return false;
      };
      if (!wantEnabled) {
        result.armed = true;
        (${WATCH_HOVER})(token, received);
      } else if (preferred && x === preferred.x && y === preferred.y && result.hovered !== false && (result.identity ?? null) === identity) {
        result.armed = true;
        const button = linkedButton;
        (${WATCH_PRESS})(token, preferred, (event, initial) => {
          if (!this.isConnected || !received(event) || linkedButton !== button) return false;
          const current = actionDetails(initial ? undefined : result);
          if (initial) return !disabled() && current.identity === result.identity;
          return current.url === result.url && current.actionBinding === result.actionBinding;
        });
        if (button) {
          globalThis[${WATCH}].button = button;
          result.linkedButton = true;
        }
      }
    }
    result.points.push({ x, y });
    return !inFrame || !hitTest || result.points.length >= (scanFrame ? 145 : 17);
  };
  if (preferred && !positionMatters && add(preferred.x, preferred.y)) return result;
  const offsets = positionMatters ? [[0,0]] : [[0,0],[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[1,-1],[-1,1],[1,1]];
  const regions = candidates.slice(0, 8);
  const offset = (side, length, edge) => length / 2 + side * (length / 2 -
    (edge ? Math.min(1.5, length / 4) : Math.min(8, length / 16)));
  for (const edge of [false, true]) {
    if (edge && (positionMatters || !hitTest)) break;
    for (const [u, v] of offsets) {
      if (edge && !u && !v) continue;
      for (const box of regions) {
        if (add(box.left + offset(u, box.w, edge), box.top + offset(v, box.h, edge))) return result;
      }
    }
  }
  if (result.points.length && !scanFrame) return result;
  if (hitTest && !positionMatters) for (const box of regions) {
    const step = Math.max(6, Math.sqrt(box.w * box.h * regions.length / 96));
    const count = length => Math.min(24, Math.max(1, Math.round(length / step)));
    const columns = count(box.w), rows = count(box.h);
    for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
      if (add(box.left + (col + .5) * box.w / columns, box.top + (row + .5) * box.h / rows)) return result;
    }
  }
  if (result.points.length) return result;
  if (!covering) return { problem: "covered", covering: "nothing (the point is outside the page)" };
  const id = covering.id ? "#" + covering.id : "";
  const classes = typeof covering.className === "string" && covering.className.trim() ? "." + covering.className.trim().split(/\\s+/).slice(0, 2).join(".") : "";
  const text = covering.isContentEditable || covering.matches("input, textarea") ? "" : (covering.innerText || covering.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 40);
  return { problem: "covered", covering: "<" + covering.tagName.toLowerCase() + id + classes + ">" + (text ? " \\"" + text + "\\"" : "") };
}`;

function covered(covering: string): DriverError {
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

interface FramePoint { point: Point; local: Point; roots?: Map<string, Point> }

async function parentPoint(frames: FrameTree, frameId: string, hit: FramePoint) {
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
  return projection(model.content).toChild(point, width, height);
}

async function watchParents(frames: FrameTree, child: string, hit: FramePoint, token: string) {
  const path = [child];
  while (path.at(-1) !== frames.mainFrameId) {
    const parent = frames.get(path.at(-1)!)?.parentId;
    if (!parent || path.includes(parent)) throw new DriverError("not-found", "The frame is gone.");
    path.push(parent);
  }
  await Promise.all(path.slice(1).map(async frameId => {
    const point = await parentPoint(frames, frameId, hit);
    await valueInWorld(frames, frameId, `(${WATCH_PRESS})(${JSON.stringify(token)}, ${JSON.stringify(point)}, () => false)`, { readOnly: false });
  }));
  return path.slice(0, -1);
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
      let point = transform.toParent(inside.point.x / width, inside.point.y / height);
      if (preferred && root === frames.mainFrameId && Math.abs(point.x - preferred.x) < .5 && Math.abs(point.y - preferred.y) < .5) point = preferred;
      if (!(point.x >= 0 && point.y >= 0 && point.x < outerWidth && point.y < outerHeight)) return [];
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

async function throughFrame(frames: FrameTree, frameId: string, points: FramePoint[], width: number, height: number, hitTest: boolean, preferred?: Point): Promise<FramePoint> {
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

// Chrome 151 hides a page's click handlers from the isolated world's onclick getter.
async function hasButtonHandler(frames: FrameTree, frameId: string, token: string) {
  const { session, result } = await callInWorld(frames, frameId, `function (token) {
    const press = globalThis[${WATCH}];
    return press?.token === token && press.button;
  }`, [token]);
  const { objectId } = result;
  if (!objectId) return true;
  try {
    const { listeners } = await session.send<{ listeners: { type: string }[] }>("DOMDebugger.getEventListeners", {
      objectId, depth: 1, pierce: true,
    }, { timeoutMs: 150, readOnly: true });
    return listeners.some(({ type }) => /^(?:click|dblclick|(?:pointer|mouse)(?:down|up))$/u.test(type));
  } finally {
    void session.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

export async function targetPoint(frames: FrameTree, handle: NodeHandle, { hitTest = true, wantEnabled = true, waitForStable = true, preferred, guard }: { hitTest?: boolean; wantEnabled?: boolean; waitForStable?: boolean; preferred?: Point; guard?: PointerGuard } = {}): Promise<Point> {
  const inFrame = handle.frameId !== frames.mainFrameId;
  const local = inFrame && preferred ? guard?.local : preferred;
  const watchPress = wantEnabled && local && guard?.intercept !== false;
  const watchHover = !wantEnabled && inFrame;
  const token = guard && hitTest && (watchPress || watchHover) ? randomUUID() : null;
  const probe = await callOnNode<Probe>(frames, handle, PROBE, [wantEnabled && hitTest, hitTest, inFrame, waitForStable, local ?? null, token, guard?.frameTime ?? null, guard?.identity ?? null, guard?.scanFrame === true], { readOnly: !token, awaitPromise: true });
  if ("problem" in probe) {
    switch (probe.problem) {
      case "gone": throw new DriverError("not-found", "The element is gone.");
      case "hidden": throw new DriverError("not-visible", "The element is not visible.");
      case "moving": throw new DriverError("not-visible", "The element is still moving.",
        probe.remainingMs ? { motionMs: probe.remainingMs } : undefined);
      case "disabled": throw new DriverError("not-editable", "The element is disabled.");
      case "covered": throw covered(probe.covering);
    }
  }
  if (token && probe.linkedButton && await hasButtonHandler(frames, handle.frameId, token).catch(() => true)) {
    await checkPress(frames, { token, childFrames: inFrame ? [handle.frameId] : undefined });
    throw new DriverError("ambiguous", "A button over this link may run another action. Check the button before clicking.");
  }
  if (guard && token && probe.armed) guard.token = token;
  if (guard && wantEnabled) {
    const changed = () => new DriverError("stale-ref", "The action changed. Take a fresh snapshot and check the target before clicking.");
    const identity = probe.identity ?? null;
    if (guard.identity !== undefined && guard.identity !== identity) throw changed();
    if (handle.rowName && probe.row !== handle.rowName) throw changed();
    if (handle.linkUrl && probe.url !== handle.linkUrl) throw changed();
    if (handle.actionBinding !== undefined && (probe.actionBinding || null) !== handle.actionBinding) throw changed();
    const differentName = handle.actionName && probe.name !== undefined && handle.actionName !== probe.name;
    const differentRole = handle.actionRole && handle.actionRole !== probe.role;
    const differentCaption = handle.actionCaption !== undefined && handle.actionCaption !== probe.caption;
    if (guard.identity === undefined && (differentName || differentRole || differentCaption)) {
      type Node = { ignored: boolean; backendDOMNodeId?: number; name?: AXName; role?: { value?: string } };
      const { nodes } = await handle.session.send<{ nodes: Node[] }>("Accessibility.queryAXTree", { backendNodeId: handle.backendNodeId });
      const current = nodes.find(node => !node.ignored && node.backendDOMNodeId === handle.backendNodeId);
      if (!current || (handle.actionRole && current.role?.value !== handle.actionRole)) throw changed();
      if (handle.actionName && String(current.name?.value ?? "").replace(/\s+/gu, " ").trim() !== handle.actionName) throw changed();
      if (differentCaption && actionCaption(current.name) !== handle.actionCaption) throw changed();
    }
    guard.identity = identity;
    guard.frameTime = probe.frameTime;
    // Chrome 159 can route the first move to a new iframe's owner before the child renderer can receive input.
    guard.retryMove = probe.hovered === false || (!!token && !probe.armed);
  }
  if (!inFrame) return probe.points[0]!;
  const candidates = probe.points.map(point => ({ point, local: point }));
  const hit = await throughFrame(frames, handle.frameId, candidates, probe.width, probe.height, hitTest, probe.hovered ? preferred : undefined).catch((error: unknown) => {
    if (guard && error instanceof DriverError && error.code === "covered") guard.scanFrame = true;
    throw error;
  });
  if (guard) {
    guard.local = hit.local;
    guard.scanFrame = false;
  }
  if (guard && wantEnabled && token && probe.armed && preferred && hit.point.x === preferred.x && hit.point.y === preferred.y) {
    // Pointer events inside a frame do not bubble to its owner. A press here would land on a late cover.
    guard.childFrames = await watchParents(frames, handle.frameId, hit, token);
  }
  return hit.point;
}
