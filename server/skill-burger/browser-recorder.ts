// Records what a person does in a browser that a bot is watching: a click, a field filled, an option chosen and the
// pages in between. The page reports through one Runtime binding so no page script or target has to be polled; the
// frames are optional. A passkey or one-time-code page pauses everything until the person leaves it.

import { isSensitivePage, normalizeTrace, type RecordedEvent, type RecordedTrace } from "../../shared/skill-burger/record.ts";
import type { CdpSession, Params } from "../browser/cdp/connection.ts";
import { parseSelector } from "../browser/cdp/selectors.ts";
import { Screencast, type ScreencastFrame, type ScreencastOptions } from "../browser/cdp/screencast.ts";

export const RECORDER_BINDING = "__ombRecordBinding";

/** What the binding may send. The page script is plain JavaScript: it runs before any module in the page. */
export const RECORDER_SCRIPT = `(() => {
  if (globalThis.__ombRecorderInstalled) return;
  globalThis.__ombRecorderInstalled = true;
  const BINDING = ${JSON.stringify(RECORDER_BINDING)};
  const SECRET = /password|passwd|passcode|passkey|one[-_. ]?time|verification[-_. ]?code|recovery[-_. ]?code|security[-_. ]?code|authenticator|\\botp\\b|\\bmfa\\b|\\b2fa\\b|\\bpin\\b|\\bcvv\\b|\\bcvc\\b|card[-_. ]?(?:number|security)|social[-_. ]?security|\\bssn\\b|api[-_. ]?key|private[-_. ]?key|secret|token/i;
  const SENSITIVE = /(passkey|webauthn|authenticator|\\/otp(?:[/?#]|$)|\\/mfa(?:[/?#]|$)|\\/2fa(?:[/?#]|$)|one[-_.]?time|verification[-_.]?code|recovery[-_.]?code)/i;
  const attrValue = (value) => JSON.stringify(String(value));
  const clamp = (value, max) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, max);
  const send = (event) => {
    try {
      const binding = globalThis[BINDING];
      if (typeof binding === "function") binding(JSON.stringify(event));
    } catch (error) {}
  };
  const sensitivePage = () => {
    try {
      return SENSITIVE.test(location.href) || Boolean(document.querySelector('input[autocomplete="one-time-code"]'));
    } catch (error) { return false; }
  };
  const tagOf = (element) => String((element && element.tagName) || "").toLowerCase();
  const hints = (element) => {
    if (!element || !element.getAttribute) return "";
    return [element.type, element.name, element.id, element.getAttribute("placeholder"), element.getAttribute("autocomplete"),
      element.getAttribute("aria-label"), element.getAttribute("data-field")].filter(Boolean).join(" ");
  };
  const secretField = (element) => {
    if (!element) return false;
    const tag = tagOf(element);
    const auto = (element.getAttribute && element.getAttribute("autocomplete")) || "";
    return (tag === "input" && String(element.type).toLowerCase() === "password") || SECRET.test(hints(element)) || /one-time-code|current-password|new-password/i.test(auto);
  };
  const visibleText = (element) => {
    if (!element) return "";
    const own = element.innerText || element.textContent || "";
    return clamp(own, 120);
  };
  const nameOf = (element) => {
    if (!element || !element.getAttribute) return "";
    const aria = element.getAttribute("aria-label");
    if (aria) return clamp(aria, 200);
    if (element.labels && element.labels.length) return visibleText(element.labels[0]);
    const title = element.getAttribute("title");
    if (title) return clamp(title, 200);
    const tag = tagOf(element);
    if (tag === "input") return clamp(element.value || element.getAttribute("placeholder") || "", 200);
    if (tag === "img") return clamp(element.getAttribute("alt") || "", 200);
    return visibleText(element);
  };
  const roleOf = (element) => {
    if (!element || !element.getAttribute) return "";
    const explicit = element.getAttribute("role");
    if (explicit) return explicit.trim().split(/\\s+/)[0].toLowerCase();
    const tag = tagOf(element);
    if (tag === "a" && element.getAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = String(element.type || "").toLowerCase();
      return ({ submit: "button", button: "button", reset: "button", checkbox: "checkbox", radio: "radio", range: "slider", search: "searchbox" })[type] || "textbox";
    }
    return "";
  };
  const unique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1; } catch (error) { return false; }
  };
  const pathFor = (element) => {
    const parts = [];
    let node = element;
    while (node && node.nodeType === 1 && parts.length < 12) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break; }
      let part = tagOf(node);
      const parent = node.parentElement;
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, (child) => child.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (node === document.body || node === document.documentElement) break;
      node = parent;
    }
    return parts.join(" > ");
  };
  const selectorFor = (element) => {
    if (!element || element.nodeType !== 1) return "";
    if (element.id && unique("#" + CSS.escape(element.id))) return "#" + CSS.escape(element.id);
    const testId = element.getAttribute && (element.getAttribute("data-testid") || element.getAttribute("data-test-id") || element.getAttribute("data-test"));
    if (testId) {
      const selector = "[data-testid=" + attrValue(testId) + "]";
      if (unique(selector)) return selector;
    }
    const name = element.getAttribute && element.getAttribute("name");
    if (name) {
      const selector = "[name=" + attrValue(name) + "]";
      if (unique(selector)) return selector;
    }
    return pathFor(element);
  };
  const page = () => ({ url: location.href });
  const emit = (event) => {
    if (sensitivePage()) return;
    send({ ...event, ...page() });
  };
  const clickable = (target) => {
    if (!target || target.nodeType !== 1) return null;
    return (target.closest && target.closest('a,button,input,select,textarea,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"]')) || target;
  };
  const onClick = (event) => {
    const element = clickable(event.target);
    if (!element) return;
    const tag = tagOf(element);
    const type = String(element.type || "").toLowerCase();
    if (tag === "select" || tag === "textarea") return;
    if (tag === "input" && type !== "checkbox" && type !== "radio" && type !== "button" && type !== "submit" && type !== "reset" && type !== "image") return;
    emit({ kind: "click", selector: selectorFor(element), role: roleOf(element), name: nameOf(element) });
  };
  const fillFor = (element) => {
    const tag = tagOf(element);
    const type = String(element.type || "").toLowerCase();
    if (tag === "input" && (type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "reset" || type === "image" || type === "file")) return null;
    const editable = element.isContentEditable || ((tag === "input" || tag === "textarea") && !element.disabled && !element.readOnly);
    if (!editable) return null;
    const secret = secretField(element);
    return {
      kind: "fill",
      selector: selectorFor(element),
      field: clamp(hints(element), 200),
      value: secret ? "" : String(element.isContentEditable ? element.innerText || "" : element.value || ""),
      ...(secret ? { secret: true } : {}),
    };
  };
  const onChange = (event) => {
    const element = event.target;
    if (!element || element.nodeType !== 1) return;
    if (tagOf(element) === "select") {
      const values = Array.from(element.selectedOptions || []).map((option) => option.value || option.label || "");
      emit({ kind: "select", selector: selectorFor(element), field: clamp(hints(element), 200), values, ...(secretField(element) ? { secret: true } : {}) });
      return;
    }
    const fill = fillFor(element);
    if (fill) emit(fill);
  };
  const timers = new WeakMap();
  const onInput = (event) => {
    const element = event.target;
    if (!element || element.nodeType !== 1) return;
    if (tagOf(element) === "select") return;
    if (!fillFor(element)) return;
    const previous = timers.get(element);
    if (previous) clearTimeout(previous);
    timers.set(element, setTimeout(() => {
      timers.delete(element);
      const fill = fillFor(element);
      if (fill) emit(fill);
    }, 400));
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("change", onChange, true);
  document.addEventListener("input", onInput, true);
})()`;

export interface RecorderSession {
  send<T = Params>(method: string, params?: Params): Promise<T>;
  on(method: string, listener: (params: Params) => void): () => void;
  onDetach?(listener: () => void): () => void;
}

export interface BrowserRecorderOptions {
  session: RecorderSession;
  now?: () => number;
  /** Capture frames as well; off by default because a demo is mostly about the steps. */
  screencast?: false | ScreencastOptions;
  /** Another page predicate; passkey and one-time-code pages are always sensitive. */
  sensitivePage?: (url: string) => boolean;
  maxEvents?: number;
}

const IMAGE_FORMAT = "image/jpeg" as const;
const FRAME_BYTES = 60_000;

/** Whether a string is a selector the browser driver can resolve later. */
export function isUsableSelector(selector: string | undefined): selector is string {
  if (!selector) return false;
  try { parseSelector(selector); return true; } catch { return false; }
}

/** One recording over a CDP page session. `start` injects once; `stop` returns the normalized trace. */
export class BrowserRecorder {
  readonly #session: RecorderSession;
  readonly #now: () => number;
  readonly #sensitive: (url: string) => boolean;
  readonly #maxEvents: number;
  readonly #events: RecordedEvent[] = [];
  readonly #offs: Array<() => void> = [];
  readonly #screencastOptions: false | ScreencastOptions;
  #screencast: Screencast | null = null;
  #scriptId: string | null = null;
  #started = false;
  #stopped = false;
  #paused = false;
  #mainFrameId: string | null = null;
  #currentUrl: string | undefined;
  #lastFrameAt = Number.NEGATIVE_INFINITY;

  constructor(options: BrowserRecorderOptions) {
    this.#session = options.session;
    this.#now = options.now ?? Date.now;
    this.#sensitive = (url) => isSensitivePage(url) || Boolean(options.sensitivePage?.(url));
    this.#maxEvents = Math.max(1, options.maxEvents ?? 2_000);
    this.#screencastOptions = options.screencast ?? false;
  }

  get paused(): boolean {
    return this.#paused;
  }

  get events(): readonly RecordedEvent[] {
    return this.#events;
  }

  async start(): Promise<this> {
    if (this.#started) return this;
    this.#started = true;
    const session = this.#session;
    await session.send("Page.enable");
    const tree = await session.send<{ frameTree?: { frame?: { id?: string } } }>("Page.getFrameTree");
    this.#mainFrameId = tree.frameTree?.frame?.id ?? null;
    await session.send("Runtime.enable").catch(() => undefined);
    await session.send("Runtime.addBinding", { name: RECORDER_BINDING });
    const added = await session.send<{ identifier?: string }>("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER_SCRIPT });
    this.#scriptId = added.identifier ?? null;
    await session.send("Runtime.evaluate", { expression: RECORDER_SCRIPT, awaitPromise: false }).catch(() => undefined);
    // Subscribed before the starting URL is read: a navigation that lands while that read is in flight must win.
    let navigated = false;
    this.#offs.push(session.on("Runtime.bindingCalled", (params) => this.#bound(params)));
    this.#offs.push(session.on("Page.frameNavigated", (params) => { if (this.#navigated(params)) navigated = true; }));
    this.#offs.push(session.on("Page.navigatedWithinDocument", (params) => { if (this.#withinDocument(params)) navigated = true; }));
    // No navigation event fires for a page that is already open, so the trace starts with the page the person sees.
    const here = await session.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
      expression: "location.href", returnByValue: true, awaitPromise: false,
    }).catch(() => undefined);
    const url = here?.result?.value;
    if (!navigated && typeof url === "string" && url) this.#sawUrl(url);
    if (this.#screencastOptions) {
      this.#screencast = new Screencast(session as unknown as CdpSession, (frame) => this.#frame(frame));
      await this.#screencast.start(this.#screencastOptions).catch(() => undefined);
    }
    this.#offs.push(session.onDetach?.(() => { this.#stopped = true; }) ?? (() => {}));
    return this;
  }

  async stop(): Promise<RecordedTrace> {
    if (!this.#stopped) {
      this.#stopped = true;
      for (const off of this.#offs.splice(0)) off();
      const session = this.#session;
      await this.#screencast?.stop().catch(() => undefined);
      await session.send("Runtime.removeBinding", { name: RECORDER_BINDING }).catch(() => undefined);
      if (this.#scriptId) await session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.#scriptId }).catch(() => undefined);
    }
    return this.snapshot();
  }

  snapshot(): RecordedTrace {
    return normalizeTrace({ events: this.#events });
  }

  #push(event: RecordedEvent): void {
    if (this.#stopped || this.#paused) return;
    this.#events.push(event);
    if (this.#events.length >= this.#maxEvents) this.#paused = true;
  }

  #bound(params: Params): void {
    if (this.#stopped || params.name !== RECORDER_BINDING) return;
    let payload: unknown;
    try { payload = JSON.parse(String(params.payload ?? "")); } catch { return; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const event = payload as Record<string, unknown>;
    if (event.kind !== "click" && event.kind !== "fill" && event.kind !== "select") return;
    const url = typeof event.url === "string" ? event.url : this.#currentUrl;
    if (url && this.#sensitive(url)) {
      this.#paused = true;
      return;
    }
    if (this.#paused) return;
    const selector = typeof event.selector === "string" && isUsableSelector(event.selector) ? event.selector.trim() : undefined;
    if (!selector) return;
    const at = this.#now();
    if (event.kind === "click") {
      this.#push({
        kind: "click", at, selector,
        ...(typeof event.role === "string" ? { role: event.role.slice(0, 40) } : {}),
        ...(typeof event.name === "string" ? { name: event.name.slice(0, 200) } : {}),
        ...(url ? { url } : {}),
      });
      return;
    }
    if (event.kind === "fill") {
      this.#push({
        kind: "fill", at, selector, value: typeof event.value === "string" ? event.value : "",
        ...(typeof event.field === "string" ? { field: event.field.slice(0, 200) } : {}),
        ...(event.secret === true ? { secret: true } : {}),
        ...(url ? { url } : {}),
      });
      return;
    }
    const values = (Array.isArray(event.values) ? event.values : typeof event.value === "string" ? [event.value] : []).filter((value): value is string => typeof value === "string");
    this.#push({
      kind: "select", at, selector, values,
      ...(typeof event.field === "string" ? { field: event.field.slice(0, 200) } : {}),
      ...(event.secret === true ? { secret: true } : {}),
      ...(url ? { url } : {}),
    });
  }

  #navigated(params: Params): boolean {
    const frame = params.frame;
    if (!frame || typeof frame !== "object") return false;
    const info = frame as Record<string, unknown>;
    if (info.parentId) return false;
    if (typeof info.id === "string") this.#mainFrameId = info.id;
    if (typeof info.url !== "string" || !info.url) return false;
    this.#sawUrl(info.url);
    return true;
  }

  #withinDocument(params: Params): boolean {
    // Without the main frame's id an iframe's hash change is indistinguishable: keep the starting-page read.
    if (!this.#mainFrameId || params.frameId !== this.#mainFrameId) return false;
    if (typeof params.url !== "string" || !params.url) return false;
    this.#sawUrl(params.url);
    return true;
  }

  #sawUrl(url: string): void {
    this.#currentUrl = url;
    this.#paused = this.#sensitive(url) || this.#events.length >= this.#maxEvents;
    if (this.#paused || !/^https?:\/\//i.test(url)) return;
    this.#push({ kind: "navigation", at: this.#now(), url });
  }

  #frame(frame: ScreencastFrame): void {
    if (this.#stopped || this.#paused) return;
    const at = this.#now();
    if (at - this.#lastFrameAt < FRAME_GAP_MS_MAX) return;
    this.#lastFrameAt = at;
    this.#push({
      kind: "screen-frame", at, mediaType: IMAGE_FORMAT,
      width: frame.metadata.deviceWidth, height: frame.metadata.deviceHeight,
      data: frame.data.subarray(0, FRAME_BYTES).toString("base64"),
    });
  }
}

// Two frames closer than this say nothing a demo needs, and they crowd out the actions.
const FRAME_GAP_MS_MAX = 1_000;
