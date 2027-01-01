// The editable-field rule follows T3 Code's apps/server/src/preview/ServerBrowserPage.ts,
// Copyright 2026 T3 Tools Inc., used under the MIT License (third_party/t3-code/LICENSE).

import { HARNESS_CALL_BUDGET_MS } from "../../harness-budget.ts";
import { FIELD_BINDING, SNAPSHOT_FOR } from "./controls.ts";
import { DriverError, isGone, isUnanswered, UnconfirmedInput } from "./errors.ts";
import { callOnNode, valueInWorld } from "./evaluate.ts";
import type { FrameTree } from "./frames.ts";
import type { Keyboard } from "./keyboard.ts";
import type { NodeHandle } from "./refs.ts";

export const EDITABLE = `function () {
  const nonText = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
  const valueTypes = ["date", "datetime-local", "month", "time", "week"];
  const isInput = this instanceof HTMLInputElement;
  const type = isInput ? (this.type || "text").toLowerCase() : "";
  const textControl = this instanceof HTMLTextAreaElement || (isInput && !nonText.includes(type));
  if (!(textControl || this.isContentEditable) || this.disabled || this.readOnly) return null;
  return { kind: isInput && valueTypes.includes(type) ? "value" : this.isContentEditable && !textControl ? "contenteditable" : "text" };
}`;

export const notEditable = () => new DriverError("not-editable", "The target is not an enabled text field, so no text was typed.");

const EDIT_GUARD = "Symbol.for('omb.edit.guard')";

// Chrome 151 can redirect Input.insertText during beforeinput. A blurred editor can even
// receive text at its last selection without another beforeinput event. For a closed
// shadow root, focusout identifies only its host, which need not be editable.
const GUARD_EDIT = `(field, active, selectContents) => {
  const key = ${EDIT_GUARD};
  globalThis[key]?.();
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const value = () => field?.value ?? field?.textContent;
  const previous = value();
  let pending, blocked = false, blurred = false;
  const refuse = () => {
    if (!pending) return;
    blocked = true;
    pending.preventDefault();
    pending.stopImmediatePropagation();
  };
  window.addEventListener("focusout", event => {
    if (event.isTrusted && !event.relatedTarget && !event.composedPath().includes(field) && document.activeElement === document.body) {
      document.getSelection()?.removeAllRanges();
    }
  }, options);
  // Chrome 151 and 159 can redirect input to a frame while it handles a focus message.
  // A selection in that window can receive input before selectionchange, without focusout or beforeinput.
  if (!field) {
    const discardSelection = event => {
      if (!event.isTrusted || document.activeElement !== document.body) return;
      const selection = document.getSelection();
      const control = selection?.anchorNode?.childNodes[selection.anchorOffset];
      const editor = node => node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
      if (editor(event.target) || editor(control)) selection?.removeAllRanges();
    };
    window.addEventListener("selectionchange", discardSelection, options);
    window.addEventListener("message", discardSelection, { signal: controller.signal });
  }
  window.addEventListener("beforeinput", event => {
    if (!event.isTrusted) return;
    pending = event;
    if (!active?.()) refuse();
  }, options);
  if (field) {
    field.addEventListener("blur", () => {
      blurred = true;
      refuse();
    }, options);
    const accept = event => {
      if (!event.isTrusted || !event.composedPath().includes(field)) return;
      pending = null;
      blurred = false;
      controller.abort();
    };
    window.addEventListener("input", accept, options);
    const root = field.getRootNode();
    if (root !== document) root.addEventListener("input", accept, options);
    window.addEventListener("beforeinput", event => {
      if (event !== pending || event.defaultPrevented || blocked) return;
      if (!active()) return refuse();
      if (selectContents) selectContents();
      else if (field.selectionStart != null && (field.selectionStart !== 0 || field.selectionEnd !== field.value.length)) {
        field.setSelectionRange(0, field.value.length);
      }
    }, { signal: controller.signal });
  }
  const clean = () => {
    controller.abort();
    clearTimeout(timer);
    delete globalThis[key];
    const cancelled = pending && (pending.defaultPrevented || field?.readOnly || field?.disabled);
    return blocked || blurred || !!(cancelled && previous !== pending.data && value() === previous);
  };
  const timer = setTimeout(clean, ${HARNESS_CALL_BUDGET_MS});
  globalThis[key] = clean;
}`;

const REPLACE = `function (binding) {
  const identity = ${FIELD_BINDING};
  const hint = this.placeholder;
  const expected = binding ?? identity(this);
  const same = () => identity(this, hint) === expected;
  const active = () => this.isConnected && this.getRootNode().activeElement === this && same();
  if (binding && !same()) return "changed";
  this.focus();
  if (!this.isConnected || this.matches(":disabled") || this.readOnly) return false;
  const control = this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement;
  const selectContents = control ? null : () => getSelection().selectAllChildren(this);
  if (control) this.select();
  else selectContents();
  if (!active()) return false;
  (${GUARD_EDIT})(this, active, selectContents);
  return "ready";
}`;

interface EditOptions {
  beforeInput?: () => void;
  discoverFrames?: () => Promise<void>;
}

export async function replaceSelection(frames: FrameTree, handle: NodeHandle, keyboard: Keyboard, text: string, options: EditOptions = {}): Promise<void> {
  const watched = new Set<string>();
  let guards;
  try {
    for (let attempt = 0; ; attempt++) {
      const others = frames.all().filter(frame => frame.id !== handle.frameId);
      const pending = await Promise.allSettled(others.map(async frame => {
        await valueInWorld(frames, frame.id, `(${GUARD_EDIT})(null)`, { readOnly: false });
        watched.add(frame.id);
      }));
      const failure = pending.find(entry => entry.status === "rejected");
      if (!failure) break;
      if (attempt > 0 || !isGone(failure.reason)) throw failure.reason;
      await options.discoverFrames?.();
    }
    options.beforeInput?.();
    const ready = await callOnNode<false | "ready" | "changed">(frames, handle, REPLACE, [handle.fieldBinding ?? null]);
    if (ready === "changed") throw changedField();
    if (!ready) throw notEditable();
    watched.add(handle.frameId);
    options.beforeInput?.();
    try {
      if (text) await keyboard.insertText(text);
      else await keyboard.press("Backspace");
    } catch (error) {
      if (isUnanswered(error) || isGone(error)) throw new UnconfirmedInput("field edit");
      throw error;
    }
  } finally {
    guards = await Promise.all([...watched].map(async id => ({
      id,
      blocked: await valueInWorld<boolean | undefined>(frames, id, `globalThis[${EDIT_GUARD}]?.()`, { readOnly: false }).catch(() => undefined),
    })));
  }
  if (guards.some(guard => guard.blocked)) throw notEditable();
  if (guards.find(guard => guard.id === handle.frameId)?.blocked === undefined) throw new UnconfirmedInput("field edit");
}

const changedField = () => new DriverError("stale-ref", "The field changed. Take a fresh snapshot before filling it.");

export async function textEntry(frames: FrameTree, handle: NodeHandle, token?: string) {
  const entry = await callOnNode<{ maxLength: number; binding: string } | "changed" | null>(frames, handle, `function (token) {
    const kind = (${EDITABLE}).call(this)?.kind;
    if ((kind !== "text" && kind !== "contenteditable") || this.matches(":disabled") ||
        this.closest("[aria-disabled]")?.getAttribute("aria-disabled")?.toLowerCase() === "true") return null;
    const binding = (${FIELD_BINDING})(this);
    if (token) {
      const index = (${SNAPSHOT_FOR})(token);
      if (!index) return "changed";
      if (index.fields.has(this)) {
        if (index.fields.get(this) !== binding) return "changed";
      } else {
        const previous = index.replacements.get(binding);
        if (!previous || previous.deref()?.isConnected) return "changed";
      }
    }
    return { maxLength: this.maxLength ?? -1, binding };
  }`, [token ?? null], { readOnly: true });
  if (entry === "changed") throw changedField();
  return entry;
}
