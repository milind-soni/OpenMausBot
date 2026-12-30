// Actionability, the editable-field rule, select's value-then-label matching
// and the messages follow T3 Code's apps/server/src/preview/ServerBrowserPage.ts,
// Copyright 2026 T3 Tools Inc., used under the MIT License
// (third_party/t3-code/LICENSE).

import type { CdpSession } from "./connection.ts";
import type { Dialogs } from "./dialogs.ts";
import { DriverError, isGone } from "./errors.ts";
import { callOnNode, valueInWorld } from "./evaluate.ts";
import type { FrameTree } from "./frames.ts";
import type { MouseButton, Mouse, Point } from "./input.ts";
import type { Keyboard } from "./keyboard.ts";
import type { NodeHandle, RefTable } from "./refs.ts";
import { resolveElement } from "./selectors.ts";
import { checkPress, hoverDelivered, targetPoint, type PointerGuard } from "./target-point.ts";

export const DEFAULT_ACTION_TIMEOUT_MS = 15_000;
const POLL_MS = 100;
export const MAX_TYPED_KEYS = 500;
const DRAG_LEAD_PX = 12;

/** A ref from a snapshot, a selector, or a point in the viewport as it is laid out now (CSS pixels). */
export type Target = { ref: string } | { selector: string } | Point;

export interface ActionContext {
  readonly session: CdpSession;
  readonly frames: FrameTree;
  readonly refs: RefTable;
  readonly mouse: Mouse;
  readonly keyboard: Keyboard;
  readonly dialogs: Dialogs;
  bringToFront(): Promise<void>;
}

export type PointerContext = Pick<ActionContext, "frames" | "mouse" | "dialogs" | "bringToFront">;

const isPoint = (target: Target): target is Point => "x" in target && "y" in target;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function element(context: ActionContext, target: Exclude<Target, Point>): Promise<NodeHandle & { ref?: string }> {
  return resolveElement(context.frames, context.refs, target);
}

function gone(handle: NodeHandle & { ref?: string }): DriverError {
  if (handle.ref) {
    return new DriverError("stale-ref", `The element ${handle.ref} is no longer on the page. Take a fresh snapshot and use its ref.`, { staleRef: true, ref: handle.ref });
  }
  return new DriverError("not-found", "The element is no longer on the page.");
}

function refuseErrorPage(context: PointerContext): void {
  const url = context.frames.main?.url ?? "";
  if (url.startsWith("chrome-error://")) {
    throw new DriverError("refused", "This tab shows the browser's own error or warning page. A person has to decide on it; navigate elsewhere to continue.");
  }
}

const NEXT_FRAME = "new Promise((resolve) => { requestAnimationFrame(() => resolve(1)); setTimeout(() => resolve(0), 50); })";

async function actionablePoint(context: PointerContext, handle: NodeHandle & { ref?: string }, deadline: number, options: { hitTest?: boolean; wantEnabled?: boolean; afterMove?: Point; guard?: PointerGuard } = {}): Promise<Point> {
  const { afterMove } = options;
  let scroll = !afterMove;
  let triedCenter = false;
  for (;;) {
    let delay = POLL_MS;
    try {
      if (scroll) {
        await handle.session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: handle.backendNodeId }).catch((error: unknown) => {
          if (isGone(error)) throw error;
        });
      }
      return await targetPoint(context.frames, handle, { ...options, waitForStable: !!afterMove || !options.guard || options.wantEnabled === false, preferred: afterMove });
    } catch (error) {
      if (isGone(error) || (error instanceof DriverError && error.code === "not-found")) throw gone(handle);
      if (!(error instanceof DriverError) || !["covered", "not-editable", "not-visible"].includes(error.code) || Date.now() >= deadline) throw error;
      const motion = error.detail?.motionMs;
      if (typeof motion === "number" && motion > 0) delay = Math.min(delay, motion);
      if (error.code === "covered" && !triedCenter) {
        triedCenter = true;
        await callOnNode(context.frames, handle, 'function () { this.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); }');
        continue;
      }
    }
    scroll = true;
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
  }
}

/** Resolves when the action finishes, or as soon as it opens a dialog (which blocks it until answered). */
export async function untilDialog(context: Pick<PointerContext, "dialogs">, action: Promise<void>): Promise<boolean> {
  const dialog = context.dialogs.nextOpen();
  try {
    const outcome = await Promise.race([action.then(() => "done" as const), dialog.opened.then(() => "dialog" as const)]);
    if (outcome === "dialog") action.catch(() => {});
    return outcome === "dialog";
  } finally {
    dialog.cancel();
  }
}

/** Shown to people watching before the agent's pointer acts there; the action waits for it. */
export type PointerReporter = (point: Point, phase: "move" | "click") => Promise<void>;

/** A point the bot passed, refused outside the viewport as it is now: a person's panel can resize it between two calls. */
async function inViewport(context: PointerContext, point: Point): Promise<Point> {
  const size = await valueInWorld<[number, number]>(context.frames, context.frames.mainFrameId, "[innerWidth, innerHeight]").catch(() => null);
  if (size && (point.x >= size[0] || point.y >= size[1])) {
    throw new DriverError("refused", `${Math.round(point.x)},${Math.round(point.y)} is outside the page's viewport, which is ${size[0]}x${size[1]} CSS pixels now. Take a new screenshot and aim inside it.`);
  }
  return point;
}

/** Where to act: found, shown to people watching, then found again, since the page may have moved meanwhile. */
async function pointAfterShowing(context: PointerContext, at: Point | (NodeHandle & { ref?: string }), deadline: number, phase: "move" | "click", pointer: PointerReporter | undefined, options: { wantEnabled?: boolean; guard?: PointerGuard } = {}): Promise<Point> {
  if ("x" in at) {
    await inViewport(context, at);
    await pointer?.(at, phase);
    return at;
  }
  const point = await actionablePoint(context, at, deadline, options);
  if (!pointer) return point;
  await pointer(point, phase);
  return actionablePoint(context, at, deadline, options);
}

export interface ClickOptions {
  button?: MouseButton;
  clickCount?: number;
  timeoutMs?: number;
  pointer?: PointerReporter;
}

export interface PointerResult extends Point {
  /** The action opened a JavaScript dialog; answer it before anything else. */
  dialog: boolean;
}

export async function click(context: ActionContext, target: Target, options: ClickOptions = {}): Promise<PointerResult> {
  return clickAt(context, async () => isPoint(target) ? target : resolveElement(context.frames, context.refs, target, { pointer: true }), options);
}

export async function clickAt(context: PointerContext, target: () => Promise<Point | NodeHandle>, { button = "left", clickCount = 1, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, pointer }: ClickOptions = {}, checked?: boolean): Promise<PointerResult> {
  await context.bringToFront();
  refuseErrorPage(context);
  const at = await target();
  const deadline = Date.now() + timeoutMs;
  const guard: PointerGuard = { intercept: button === "left" };
  let point = await pointAfterShowing(context, at, deadline, "click", pointer, { guard });
  for (;;) {
    if (await untilDialog(context, context.mouse.move(point.x, point.y))) return { ...point, dialog: true };
    if ("x" in at) break;
    const confirmed = await actionablePoint(context, at, deadline, { afterMove: point, guard });
    if (!guard.retryMove && confirmed.x === point.x && confirmed.y === point.y) break;
    if (Date.now() >= deadline) throw new DriverError("not-visible", "The element keeps moving under the pointer.");
    point = confirmed;
  }
  if (checked !== undefined && !("x" in at) && !await needsToggle(context.frames, at, checked)) {
    await checkPress(context.frames, guard);
    return { ...point, dialog: false };
  }
  for (let count = 1; count <= clickCount; count++) {
    if (count > 1 && !("x" in at)) {
      const same = await targetPoint(context.frames, at, { waitForStable: false, preferred: point, guard }).catch(() => null);
      if (!same || guard.retryMove || same.x !== point.x || same.y !== point.y) {
        throw new DriverError("execution", `Sent ${count - 1} click${count === 2 ? "" : "s"}, then stopped because the target changed. Take a new snapshot.`);
      }
    }
    if (await untilDialog(context, context.mouse.clickHere(button, count))) return { ...point, dialog: true };
    if (await untilDialog(context, checkPress(context.frames, guard))) return { ...point, dialog: true };
  }
  return { ...point, dialog: false };
}

export async function hover(context: ActionContext, target: Target, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, pointer }: { timeoutMs?: number; pointer?: PointerReporter } = {}): Promise<Point> {
  await context.bringToFront();
  const at = isPoint(target) ? target : await element(context, target);
  const deadline = Date.now() + timeoutMs;
  const guard: PointerGuard = {};
  let point = await pointAfterShowing(context, at, deadline, "move", pointer, { wantEnabled: false, guard });
  for (let moves = 0; ; moves++) {
    if (await untilDialog(context, context.mouse.move(point.x, point.y))) return point;
    if ("x" in at || await hoverDelivered(context.frames, at, guard)) return point;
    if (moves === 2 || Date.now() >= deadline) throw new DriverError("not-visible", "The frame did not receive the hover.");
    point = await actionablePoint(context, at, deadline, { wantEnabled: false, guard, afterMove: point });
  }
}

const EDITABLE = `function () {
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  const valueTypes = ["date", "datetime-local", "month", "time", "week"];
  const isInput = this instanceof HTMLInputElement;
  const type = isInput ? (this.type || "text").toLowerCase() : "";
  const textControl = this instanceof HTMLTextAreaElement || (isInput && !nonText.includes(type));
  if (!(textControl || this.isContentEditable) || this.disabled || this.readOnly) return null;
  return { kind: isInput && valueTypes.includes(type) ? "value" : this.isContentEditable && !textControl ? "contenteditable" : "text" };
}`;

const FOCUSED = `function () {
  const root = this.getRootNode();
  const active = root.activeElement;
  return active != null && (active === this || this.contains(active));
}`;

const SET_VALUE = `function (value) {
  this.value = value;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return this.value;
}`;

const notEditable = () => new DriverError("not-editable", "The target is not an enabled text field, so no text was typed.");

async function focusEditable(context: ActionContext, handle: NodeHandle & { ref?: string }): Promise<"text" | "value" | "contenteditable"> {
  let editable: { kind: "text" | "value" | "contenteditable" } | null;
  try {
    editable = await callOnNode<{ kind: "text" | "value" | "contenteditable" } | null>(context.frames, handle, EDITABLE, [], { readOnly: true });
  } catch (error) {
    if (isGone(error) || (error instanceof DriverError && error.code === "not-found")) throw gone(handle);
    throw error;
  }
  if (!editable) throw notEditable();
  await handle.session.send("DOM.focus", { backendNodeId: handle.backendNodeId });
  if (!(await callOnNode<boolean>(context.frames, handle, FOCUSED, [], { readOnly: true }))) throw notEditable();
  return editable.kind;
}

/** Clears the field and inserts the text in one input event, as a paste would. */
export async function fill(context: ActionContext, target: Exclude<Target, Point>, text: string): Promise<void> {
  await context.bringToFront();
  refuseErrorPage(context);
  const handle = await element(context, target);
  const kind = await focusEditable(context, handle);
  // Date and time fields take no typed text: set them like a picker would (the events are untrusted).
  if (kind === "value") {
    await callOnNode(context.frames, handle, SET_VALUE, [text]);
    return;
  }
  await context.keyboard.press("ControlOrMeta+A");
  await context.keyboard.press("Backspace");
  if (text) await context.keyboard.insertText(text);
}

const FOCUSED_SOMEWHERE = `(() => {
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  return active != null && active !== document.body && active !== document.documentElement;
})()`;

/** Key events per character into the target (or the focused field); past 500 characters the rest is inserted as text. */
export async function type(context: ActionContext, target: Exclude<Target, Point> | null, text: string): Promise<void> {
  await context.bringToFront();
  refuseErrorPage(context);
  if (target) await focusEditable(context, await element(context, target));
  else if (!(await valueInWorld<boolean>(context.frames, context.frames.mainFrameId, FOCUSED_SOMEWHERE))) {
    throw new DriverError("not-editable", "Nothing is focused to type into. Pass the field's ref, or click it first.");
  }
  const chars = [...text];
  await context.keyboard.type(chars.slice(0, MAX_TYPED_KEYS).join(""));
  if (chars.length > MAX_TYPED_KEYS) await context.keyboard.insertText(chars.slice(MAX_TYPED_KEYS).join(""));
}

/** A key chord such as "Enter" or "ControlOrMeta+A"; returns early if it opens a dialog. */
export async function press(context: ActionContext, chord: string): Promise<{ dialog: boolean }> {
  await context.bringToFront();
  return { dialog: await untilDialog(context, context.keyboard.press(chord)) };
}

const SELECT_INFO = `function () {
  if (!(this instanceof HTMLSelectElement)) return null;
  return { multiple: this.multiple, disabled: this.disabled, value: this.value, options: [...this.options].map((option) => ({ value: option.value, label: option.label.trim(), disabled: option.disabled })) };
}`;

const SELECT_VALUES = `function (values) {
  for (const option of this.options) option.selected = values.includes(option.value);
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return [...this.selectedOptions].map((option) => option.value);
}`;

interface SelectInfo {
  multiple: boolean;
  disabled: boolean;
  value: string;
  options: Array<{ value: string; label: string; disabled: boolean }>;
}

/** Each entry matches an option by value first, then by its visible label. A single choice is typed, as a person would. */
export async function select(context: ActionContext, target: Exclude<Target, Point>, values: readonly string[]): Promise<{ selected: string[] }> {
  await context.bringToFront();
  refuseErrorPage(context);
  const handle = await element(context, target);
  const info = await callOnNode<SelectInfo | null>(context.frames, handle, SELECT_INFO, [], { readOnly: true }).catch((error: unknown) => {
    if (isGone(error) || (error instanceof DriverError && error.code === "not-found")) throw gone(handle);
    throw error;
  });
  if (!info) throw new DriverError("not-editable", "This element is not a <select>. Click a custom dropdown, then click its option.");
  if (info.disabled) throw new DriverError("not-editable", "This list is disabled.");
  const chosen = values.map((entry) => {
    const option = info.options.find((candidate) => candidate.value === entry) ?? info.options.find((candidate) => candidate.label === entry.trim());
    if (!option) throw new DriverError("not-found", `No option matches "${entry}". The options are: ${info.options.map((candidate) => candidate.label).slice(0, 30).join(", ")}.`);
    if (option.disabled) throw new DriverError("not-editable", `The option "${option.label}" is disabled.`);
    return option;
  });
  if (!info.multiple && chosen.length !== 1) throw new DriverError("refused", "This list takes exactly one option.");
  if (!info.multiple) {
    const option = chosen[0]!;
    if (info.value === option.value) return { selected: [option.value] };
    const label = option.label.toLowerCase();
    const typeable = label.length > 0 && info.options.filter((candidate) => candidate.label.toLowerCase().startsWith(label)).length === 1;
    if (typeable) {
      await handle.session.send("DOM.focus", { backendNodeId: handle.backendNodeId });
      await context.keyboard.type(option.label);
      const after = await callOnNode<SelectInfo | null>(context.frames, handle, SELECT_INFO, [], { readOnly: true });
      if (after?.value === option.value) return { selected: [option.value] };
    }
  }
  // Several choices, or a label typing cannot reach: set from the isolated world (the input and change events are untrusted).
  return { selected: await callOnNode<string[]>(context.frames, handle, SELECT_VALUES, [chosen.map((option) => option.value)]) };
}

const CHECK_STATE = `function () {
  const role = (this.getAttribute && this.getAttribute("role")) || "";
  if (this instanceof HTMLInputElement && (this.type === "checkbox" || this.type === "radio")) return { kind: this.type, checked: this.indeterminate ? "mixed" : this.checked };
  if (["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role)) {
    const value = this.getAttribute("aria-checked");
    return { kind: role.includes("radio") ? "radio" : "checkbox", checked: value === "mixed" ? "mixed" : value === "true" };
  }
  return null;
}`;

type CheckState = { kind: "checkbox" | "radio"; checked: boolean | "mixed" } | null;

export async function needsToggle(frames: FrameTree, handle: NodeHandle, checked: boolean): Promise<boolean> {
  const state = await callOnNode<CheckState>(frames, handle, CHECK_STATE, [], { readOnly: true });
  if (!state) throw new DriverError("not-editable", "This element is not a checkbox, radio button or switch.");
  if (state.checked === checked) return false;
  if (!checked && state.kind === "radio") throw new DriverError("refused", "A radio button cannot be unchecked. Choose another option instead.");
  return true;
}

export async function confirmToggle(frames: FrameTree, handle: NodeHandle, checked: boolean) {
  const after = await callOnNode<CheckState>(frames, handle, CHECK_STATE, [], { readOnly: true });
  if (after?.checked !== checked) throw new DriverError("execution", `Clicking did not ${checked ? "check" : "uncheck"} the element.`);
}

export async function check(context: ActionContext, target: Exclude<Target, Point>, checked = true, options: { timeoutMs?: number } = {}): Promise<{ checked: boolean; changed: boolean }> {
  const handle = await element(context, target);
  if (!await needsToggle(context.frames, handle, checked)) return { checked, changed: false };
  await clickAt(context, async () => handle, options, checked);
  await confirmToggle(context.frames, handle, checked);
  return { checked, changed: true };
}

const DRAG_PROBE = `(() => {
  globalThis.__ombDragStarted = false;
  addEventListener("dragstart", () => { globalThis.__ombDragStarted = true; }, { capture: true, once: true });
  return true;
})()`;

/** An HTML5 drag-and-drop when the source starts one (Input.setInterceptDrags), otherwise a pressed-mouse move. */
export async function drag(context: ActionContext, from: Target, to: Target, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS, pointer }: { timeoutMs?: number; pointer?: PointerReporter } = {}): Promise<{ from: Point; to: Point; dropped: "html5" | "mouse" }> {
  await context.bringToFront();
  refuseErrorPage(context);
  const deadline = Date.now() + timeoutMs;
  const source = isPoint(from) ? null : await element(context, from);
  let start = await pointAfterShowing(context, source ?? (from as Point), deadline, "move", pointer);
  const end = isPoint(to) ? await inViewport(context, to) : await actionablePoint(context, await element(context, to), deadline, { hitTest: false });
  if (source && !isPoint(to)) start = await targetPoint(context.frames, source, { waitForStable: false, preferred: start });
  const sourceFrame = source?.frameId ?? context.frames.mainFrameId;
  const session = context.session;
  const intercepted: { data: Record<string, unknown> | null } = { data: null };
  const off = session.on("Input.dragIntercepted", (params) => {
    intercepted.data = params.data as Record<string, unknown>;
  });
  await session.send("Input.setInterceptDrags", { enabled: true });
  try {
    await valueInWorld(context.frames, sourceFrame, DRAG_PROBE, { readOnly: false });
    await context.mouse.move(start.x, start.y);
    if (source) {
      const hit = await targetPoint(context.frames, source, { waitForStable: false, preferred: start });
      if (hit.x !== start.x || hit.y !== start.y) throw new DriverError("not-visible", "The drag source moved. Take a new snapshot.");
    }
    await context.mouse.down();
    // Past Chrome's drag threshold, toward the target.
    const distance = Math.hypot(end.x - start.x, end.y - start.y);
    const lead = distance > 0 ? Math.min(distance, Math.max(DRAG_LEAD_PX, distance / 10)) / distance : 0;
    await context.mouse.move(start.x + (distance > 0 ? (end.x - start.x) * lead : DRAG_LEAD_PX), start.y + (end.y - start.y) * lead, { steps: 2 });
    const started = await valueInWorld<boolean>(context.frames, sourceFrame, "globalThis.__ombDragStarted === true").catch(() => false);
    if (started) {
      for (const until = Date.now() + 2_000; !intercepted.data && Date.now() < until;) await sleep(10);
    }
    const data = intercepted.data;
    if (data) {
      await session.send("Input.setInterceptDrags", { enabled: false });
      for (const type of ["dragEnter", "dragOver", "drop"]) {
        await session.send("Input.dispatchDragEvent", { type, x: end.x, y: end.y, data, modifiers: context.keyboard.modifiers });
      }
      await context.mouse.move(end.x, end.y);
      await context.mouse.up();
      return { from: start, to: end, dropped: "html5" };
    }
    await context.mouse.move(end.x, end.y, { steps: 8 });
    await context.mouse.up();
    return { from: start, to: end, dropped: "mouse" };
  } finally {
    off();
    await session.send("Input.setInterceptDrags", { enabled: false }).catch(() => {});
  }
}

const VIEWPORT_CENTER = "({ x: innerWidth / 2, y: innerHeight / 2 })";

/** A mouse wheel over the target, or over the middle of the viewport. */
export async function scroll(context: ActionContext, target: Target | null, deltaX: number, deltaY: number, { timeoutMs = DEFAULT_ACTION_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<Point> {
  await context.bringToFront();
  const point = target === null
    ? await valueInWorld<Point>(context.frames, context.frames.mainFrameId, VIEWPORT_CENTER)
    : isPoint(target) ? await inViewport(context, target) : await actionablePoint(context, await element(context, target), Date.now() + timeoutMs, { hitTest: false });
  await context.mouse.move(point.x, point.y);
  await context.mouse.wheel(deltaX, deltaY);
  await valueInWorld(context.frames, context.frames.mainFrameId, NEXT_FRAME, { awaitPromise: true }).catch(() => {});
  return point;
}
