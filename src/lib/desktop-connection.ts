import type RFB from "@novnc/novnc";
import { DESKTOP_VIEWER_TARGET } from "../../shared/desktop-viewer";
import { isMacPlatform } from "./keyboard-shortcuts";
import { serverFetch } from "./relay-server";

export interface DesktopConnectionEvents {
  connected(): void;
  disconnected(): void;
  clipboard?(text: string): void;
}

/** The connection never came up: the link was wrong, the desktop is gone, or it did not answer in time. */
export class DesktopUnreachable extends Error {
  readonly invalid: boolean;
  constructor(invalid = false) {
    super(invalid ? "invalid desktop link" : "desktop unreachable");
    this.invalid = invalid;
  }
}

/** Security: only desktop pixels and input cross the VM boundary. The app's own noVNC client talks RFB through the
 * desktop proxy; the VM never supplies page code. A VPS opens its tunnel first; a Local VM's viewer runs with it. */
export async function connectDesktop(screen: HTMLElement, target: string, options: {
  threadId?: string | null;
  signal: AbortSignal;
  events: DesktopConnectionEvents;
}): Promise<RFB> {
  if (!DESKTOP_VIEWER_TARGET.test(target)) throw new DesktopUnreachable(true);
  const { signal: cancelled, events } = options;
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(30_000)]);
  if (target.startsWith("vps/")) {
    const query = options.threadId ? `?${new URLSearchParams({ threadId: options.threadId })}` : "";
    const joined = await serverFetch(`/api/bots/${target.slice(4)}/computer/join${query}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal,
    });
    if (!joined.ok) throw new DesktopUnreachable();
  }
  const path = `/api/desktop-viewer/${target}`;
  const response = await serverFetch(path, { signal, credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new DesktopUnreachable();
  const config = await response.json();
  const NoVNC = await loadNoVNC();
  cancelled.throwIfAborted();
  return openDesktop(NoVNC, screen, socketUrl(`${path}/websockify`), { password: config.password ?? "", signal: cancelled, events });
}

const DECODER_PROBE_MS = 2_000;
let noVNCLoading: Promise<typeof RFB> | undefined;

/** noVNC 1.7 awaits a WebCodecs H.264 decode probe at the top of its module. The probe declares its 16×16 test frame
 * as 1920×1080, so on some Android phones Chromium hands it to a hardware decoder that cannot take a frame that small,
 * and `VideoDecoder.flush()` never settles: the module never finishes loading. It therefore loads with the first
 * desktop rather than with the app, and each WebCodecs answer the probe waits on gets `DECODER_PROBE_MS`, past which
 * noVNC goes on without H.264 and keeps its other encodings. */
export function loadNoVNC(): Promise<typeof RFB> {
  noVNCLoading ??= (async () => {
    const restore = limitDecoderProbe(DECODER_PROBE_MS);
    try {
      return (await import("@novnc/novnc")).default;
    } finally {
      restore();
    }
  })().catch((error: unknown) => {
    noVNCLoading = undefined;
    throw error;
  });
  return noVNCLoading;
}

/** Until the returned restore, noVNC's probe gets `ms` per WebCodecs answer: past it, the probe's `flush()` fails and
 * closes its decoder, and `isConfigSupported()` reports the probe's config unsupported. Every other decoder and support
 * query, such as a phone stream's, is left alone. */
export function limitDecoderProbe(ms: number): () => void {
  if (typeof VideoDecoder !== "function") return () => {};
  const { configure, flush } = VideoDecoder.prototype;
  const { isConfigSupported } = VideoDecoder;
  const probes = new WeakSet<VideoDecoder>();
  VideoDecoder.prototype.configure = function (this: VideoDecoder, config: VideoDecoderConfig) {
    if (isNoVNCProbe(config)) probes.add(this);
    configure.call(this, config);
  };
  VideoDecoder.prototype.flush = function (this: VideoDecoder) {
    if (!probes.has(this)) return flush.call(this);
    return answerWithin(flush.call(this), ms, (_resolve, reject) => {
      reject(new DOMException("VideoDecoder.flush() did not finish", "TimeoutError"));
      if (this.state !== "closed") this.close();
    });
  };
  VideoDecoder.isConfigSupported = (config) =>
    isNoVNCProbe(config)
      ? answerWithin(isConfigSupported.call(VideoDecoder, config), ms, (resolve) => resolve({ supported: false, config }))
      : isConfigSupported.call(VideoDecoder, config);
  return () => {
    VideoDecoder.prototype.configure = configure;
    VideoDecoder.prototype.flush = flush;
    VideoDecoder.isConfigSupported = isConfigSupported;
  };
}

/** The fixed config noVNC 1.7's probe asks about and configures with. */
function isNoVNCProbe(config: VideoDecoderConfig): boolean {
  return config.codec === "avc1.42401f" && config.codedWidth === 1920 && config.codedHeight === 1080 && config.optimizeForLatency === true;
}

function answerWithin<T>(answer: Promise<T>, ms: number, late: (resolve: (value: T) => void, reject: (reason: Error) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => late(resolve, reject), ms);
    void answer.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** A same-origin WebSocket address for `path`. */
export function socketUrl(path: string): string {
  const websocket = new URL(path, location.href);
  websocket.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return websocket.href;
}

/** The app's noVNC client on an RFB WebSocket the server proxies, scaled into `screen`, with the local paste shortcut
 * carried over. A bot's computer and a bot's browser window on a Cloud both show through it. */
export function openDesktop(NoVNC: typeof RFB, screen: HTMLElement, socket: string | WebSocket, { password = "", signal: cancelled, events }: {
  password?: string;
  signal: AbortSignal;
  events: DesktopConnectionEvents;
}): RFB {
  const client = new NoVNC(screen, socket, {
    credentials: { password, username: "", target: "" },
  });
  client.scaleViewport = true;
  client.background = "var(--color-inset)";
  let ended = false;
  const deadline = setTimeout(() => { client.disconnect(); end(); }, 15_000);
  function end() {
    clearTimeout(deadline);
    if (ended || cancelled.aborted) return;
    ended = true;
    events.disconnected();
  }
  cancelled.addEventListener("abort", () => clearTimeout(deadline), { once: true });
  client.addEventListener("connect", () => {
    clearTimeout(deadline);
    if (!cancelled.aborted) events.connected();
  });
  client.addEventListener("disconnect", end);
  client.addEventListener("clipboard", (event) => {
    if (!cancelled.aborted) events.clipboard?.(event.detail.text);
  });
  forwardPaste(screen, client, cancelled);
  return client;
}

const XK_CONTROL_L = 0xffe3;
const XK_CONTROL_R = 0xffe4;
const XK_V = 0x76;
// noVNC sends a Mac's ⌘ keys to the desktop as Alt_L (left) and Super_L (right).
const MAC_COMMAND_KEYSYMS: Record<string, number> = { MetaLeft: 0xffe9, MetaRight: 0xffeb };

/** The local paste shortcut (⌘V on a Mac, Ctrl+V elsewhere) puts the local clipboard's text on the desktop's
 * clipboard and presses Ctrl+V there. noVNC would send the shortcut on as raw keys and stop the browser pasting, so
 * the screen takes it first and lets the browser's paste event bring the text, with no clipboard permission prompt. */
function forwardPaste(screen: HTMLElement, client: RFB, signal: AbortSignal): void {
  const mac = isMacPlatform();
  const pasteModifier = mac ? /^Meta(Left|Right)$/ : /^Control(Left|Right)$/;
  // The paste modifier the person is holding down, which noVNC has already sent on.
  let held: string | null = null;
  screen.addEventListener("keydown", (event) => {
    if (pasteModifier.test(event.code)) held = event.code;
    const modifier = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (client.viewOnly || !modifier || event.altKey || event.shiftKey || !isPasteKey(event)) return;
    event.stopPropagation();
  }, { capture: true, signal });
  screen.addEventListener("keyup", (event) => { if (event.code === held) held = null; }, { capture: true, signal });
  screen.addEventListener("focusout", () => { held = null; }, { signal });
  screen.addEventListener("paste", (event) => {
    event.preventDefault();
    pasteOnDesktop(client, event.clipboardData?.getData("text/plain") ?? "", held);
  }, { signal });
}

/** V, or the physical V key on a layout whose letter there isn't Latin (Russian "м"), as the browser itself pastes on. */
function isPasteKey(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase();
  return key === "v" || (event.code === "KeyV" && !/^[a-z]$/.test(key));
}

/** `held` is the modifier the person holds that noVNC already sent down: Ctrl stays down for their own release; a Mac's
 * ⌘ is let go once Ctrl is down, so the desktop sees Ctrl+V and not a lone ⌘ tap. */
function pasteOnDesktop(client: RFB, text: string, held: string | null): void {
  if (client.viewOnly) return;
  if (text) client.clipboardPasteFrom(text);
  const ctrl = held?.startsWith("Control") ? held : "ControlLeft";
  client.sendKey(ctrl === "ControlRight" ? XK_CONTROL_R : XK_CONTROL_L, ctrl, true);
  if (held && held in MAC_COMMAND_KEYSYMS) client.sendKey(MAC_COMMAND_KEYSYMS[held]!, held, false);
  client.sendKey(XK_V, "KeyV");
  if (ctrl !== held) client.sendKey(XK_CONTROL_L, ctrl, false);
}

/** Explicit text entry works with phone keyboards without reading the clipboard; non-Latin text uses Unicode keysyms. */
export function typeOnDesktop(client: RFB, text: string): void {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    client.sendKey(code === 10 ? 0xff0d : code === 9 ? 0xff09 : code <= 255 ? code : 0x01000000 | code, null);
  }
}
