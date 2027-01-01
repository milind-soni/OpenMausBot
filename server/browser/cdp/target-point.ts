import { randomUUID } from "node:crypto";
import { HARNESS_CALL_BUDGET_MS } from "../../harness-budget.ts";
import { actionCaption, ACTION_DETAILS, ACTION_LABEL, ACTION_SELECTOR, CHECK_STATE, CONTENT_RECTS, CONTROL_SELECTOR, type AXName } from "./controls.ts";
import { DriverError, isGone, UnconfirmedInput } from "./errors.ts";
import { callInWorld, callOnNode, valueInWorld } from "./evaluate.ts";
import { covered, type FramePoint, parentPoint, throughFrame } from "./frame-point.ts";
import type { FrameTree } from "./frames.ts";
import type { Point } from "./input.ts";
import type { NodeHandle } from "./refs.ts";

type Probe =
  | { problem: "gone" | "hidden" | "disabled" }
  | { problem: "moving"; remainingMs?: number }
  | { problem: "covered"; covering: string }
  | { points: Point[]; moved?: Point; width: number; height: number; frameTime?: number; armed?: boolean; satisfied?: boolean; linkedButton?: boolean; hovered?: boolean; identity?: string; name?: string; role?: string; caption?: string; row?: string; url?: string; actionBinding?: string };

export interface PointerGuard {
  toggle?: { checked: boolean; satisfied?: boolean };
  retryMove?: boolean;
  frameTime?: number;
  identity?: string | null;
  token?: string;
  intercept?: boolean;
  childFrames?: string[];
  local?: Point;
  moveToken?: string;
  scanFrame?: boolean;
}

const WATCH = "Symbol.for('omb.pointer.press')";

// Chrome 151 and 159 can round click coordinates differently from pointerdown in transformed frames.
const WATCH_PRESS = `(token, point, permitted) => {
  const slot = ${WATCH};
  globalThis[slot]?.finish();
  const listeners = new AbortController();
  let pointerId;
  let blocked = false;
  const finish = () => {
    listeners.abort();
    clearTimeout(timer);
    delete globalThis[slot];
    return blocked;
  };
  const timer = setTimeout(() => {
    finish();
    globalThis[slot] = { token, finish: () => "expired" };
  }, ${HARNESS_CALL_BUDGET_MS});
  globalThis[slot] = { token, finish };
  const atPoint = event => {
    const x = event.clientX - point.x, y = event.clientY - point.y;
    if (Math.max(Math.abs(x), Math.abs(y)) <= 1) return true;
    if (!point.moved) return false;
    const dx = point.moved.x - point.x, dy = point.moved.y - point.y;
    const lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) return false;
    const t = Math.min(1, Math.max(0, (x * dx + y * dy) / lengthSquared));
    return Math.max(Math.abs(x - t * dx), Math.abs(y - t * dy)) <= 1;
  };
  const intercept = event => {
    if (!event.isTrusted) return;
    if (pointerId !== undefined && event.type === "pointerdown") return listeners.abort();
    if (event.button !== 0) return;
    if (event.type === "pointerdown") {
      if (!atPoint(event)) return;
      if (event.pointerType !== "mouse") {
        listeners.abort();
        return;
      }
      pointerId = event.pointerId;
      if (!permitted(event, true)) blocked = "press";
    } else if (pointerId === undefined || (event.pointerId !== undefined && event.pointerId !== pointerId)) return;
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
  const finish = (frameId: string) => valueInWorld<false | "press" | "release" | "expired">(frames, frameId, `(() => {
    const press = globalThis[${WATCH}];
    return press?.token === ${JSON.stringify(token)} && press.finish();
  })()`, { readOnly: false }).catch((error: unknown) => {
    if (isGone(error) || (error instanceof DriverError && error.code === "not-found")) return false;
    throw error;
  });
  const results = await Promise.all([frames.mainFrameId, ...(guard.childFrames ?? [])].map(finish));
  if (results.includes("expired")) throw new UnconfirmedInput("pointer press");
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
    globalThis[slot].point = { x: event.clientX, y: event.clientY };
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

const PROBE = `async function (wantEnabled, hitTest, inFrame, waitForStable, preferred, token, frameTime, identity, scanFrame, moveToken, checked) {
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
  const state = () => (${CHECK_STATE}).call(this);
  if (checked != null) {
    const current = state();
    if (!current || (!checked && current.kind === "radio" && current.checked !== checked)) return { problem: "disabled" };
    result.satisfied = current.checked === checked;
  }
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
    const hover = globalThis[${HOVER}];
    if (result.hovered && moveToken && hover?.token === moveToken && hover.point) {
      const { x, y } = hover.point;
      if (Math.abs(x - preferred.x) <= 8 && Math.abs(y - preferred.y) <= 8) result.moved = hover.point;
      hover.finish();
    }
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
    if ((token || (moveToken && !preferred)) && !result.armed) {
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
      } else if (!preferred && moveToken) {
        result.armed = true;
        (${WATCH_HOVER})(moveToken, received);
      } else if (preferred && x === preferred.x && y === preferred.y && result.hovered !== false && (result.identity ?? null) === identity) {
        result.armed = true;
        const button = linkedButton;
        (${WATCH_PRESS})(token, { ...preferred, moved: result.moved }, (event, initial) => {
          if (!this.isConnected || !received(event) || linkedButton !== button) return false;
          if (initial && checked != null) {
            const current = state();
            if (!current || current.checked === checked || (!checked && current.kind === "radio")) return false;
          }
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

async function watchParents(frames: FrameTree, child: string, hit: FramePoint, token: string, guard: PointerGuard) {
  const path = [child];
  while (path.at(-1) !== frames.mainFrameId) {
    const parent = frames.get(path.at(-1)!)?.parentId;
    if (!parent || path.includes(parent)) throw new DriverError("not-found", "The frame is gone.");
    path.push(parent);
  }
  guard.childFrames = path.slice(0, -1);
  const installs = await Promise.allSettled(path.slice(1).map(async frameId => {
    const point = await parentPoint(frames, frameId, hit);
    await valueInWorld(frames, frameId, `(${WATCH_PRESS})(${JSON.stringify(token)}, ${JSON.stringify(point)}, () => false)`, { readOnly: false });
  }));
  const failed = installs.find(entry => entry.status === "rejected");
  if (failed) throw failed.reason;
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
  if (wantEnabled && guard?.token) await checkPress(frames, guard);
  const inFrame = handle.frameId !== frames.mainFrameId;
  const local = inFrame && preferred ? guard?.local : preferred;
  const watchPress = wantEnabled && local && guard?.intercept !== false;
  const watchHover = !wantEnabled && inFrame;
  const token = guard && hitTest && (watchPress || watchHover) ? randomUUID() : null;
  const moveToken = inFrame && guard && hitTest && wantEnabled && guard.intercept !== false
    ? guard.moveToken ??= randomUUID() : null;
  const probe = await callOnNode<Probe>(frames, handle, PROBE, [wantEnabled && hitTest, hitTest, inFrame, waitForStable, local ?? null, token, guard?.frameTime ?? null, guard?.identity ?? null, guard?.scanFrame === true, moveToken, preferred ? guard?.toggle?.checked ?? null : null], { readOnly: !token && !moveToken, awaitPromise: true });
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
  if (guard && token && probe.armed) {
    guard.token = token;
    if (inFrame && wantEnabled) guard.childFrames = [handle.frameId];
  }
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
    if (guard.toggle) guard.toggle.satisfied = probe.satisfied;
    guard.identity = identity;
    guard.frameTime = probe.frameTime;
    // Chrome 159 can route the first move to a new iframe's owner before the child renderer can receive input.
    guard.retryMove = probe.hovered === false || (!!token && !probe.armed);
  }
  if (!inFrame) return probe.points[0]!;
  const candidates = probe.points.map(point => ({
    point: probe.moved && point.x === local?.x && point.y === local.y ? { ...point, moved: probe.moved } : point,
    local: point,
  }));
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
    await watchParents(frames, handle.frameId, hit, token, guard);
  }
  return hit.point;
}
