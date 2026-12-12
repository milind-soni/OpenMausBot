// @vitest-environment happy-dom
// One connection path for every in-app desktop: the panel's live desktop and the full-page viewer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clients = vi.hoisted(() => [] as Array<{
  url: string;
  password: string;
  listeners: Map<string, Array<(event: { detail: { text: string } }) => void>>;
  disconnected: number;
  viewOnly: boolean;
  pasted: string[];
  keys: unknown[][];
  emit(type: string, text?: string): void;
}>);
const novnc = vi.hoisted(() => ({ loads: 0 }));
vi.mock("@novnc/novnc", () => {
  novnc.loads++;
  return {
    default: class {
      url: string;
      password: string;
      listeners = new Map<string, Array<(event: { detail: { text: string } }) => void>>();
      disconnected = 0;
      viewOnly = false;
      pasted: string[] = [];
      keys: unknown[][] = [];
      scaleViewport = false;
      background = "";
      constructor(_screen: HTMLElement, url: string, options: { credentials: { password: string } }) {
        this.url = url;
        this.password = options.credentials.password;
        clients.push(this);
      }
      addEventListener(type: string, listener: (event: { detail: { text: string } }) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
      }
      clipboardPasteFrom(text: string) {
        this.pasted.push(text);
      }
      sendKey(...key: unknown[]) {
        this.keys.push(key);
      }
      disconnect() {
        this.disconnected++;
        this.emit("disconnect");
      }
      emit(type: string, text = "") {
        for (const listener of this.listeners.get(type) ?? []) listener({ detail: { text } });
      }
    },
  };
});

const { connectDesktop, DesktopUnreachable, limitDecoderProbe, typeOnDesktop } = await import("./desktop-connection");
const loadedWithTheModule = novnc.loads;
const asked: string[] = [];
const events = () => ({ connected: vi.fn(), disconnected: vi.fn(), clipboard: vi.fn() });

beforeEach(() => {
  clients.length = 0;
  asked.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    asked.push(`${init?.method ?? "GET"} ${url}`);
    return new Response(JSON.stringify({ password: "fixture-secret" }), { status: 200 });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.ogb;
});

describe("connecting to a desktop", () => {
  it("loads noVNC with the first desktop rather than with the app, and once", async () => {
    expect(loadedWithTheModule).toBe(0);
    await connectDesktop(document.createElement("div"), "local/shared", { signal: new AbortController().signal, events: events() });
    await connectDesktop(document.createElement("div"), "local/shared", { signal: new AbortController().signal, events: events() });
    expect(novnc.loads).toBe(1);
  });

  it("speaks RFB through the app's own proxy, never the VM's page", async () => {
    const on = events();
    await connectDesktop(document.createElement("div"), `local/bot-${"a".repeat(64)}`, { signal: new AbortController().signal, events: on });
    expect(asked).toEqual([`GET /api/desktop-viewer/local/bot-${"a".repeat(64)}`]);
    expect(clients[0]!.url).toBe(`ws://${location.host}/api/desktop-viewer/local/bot-${"a".repeat(64)}/websockify`);
    expect(clients[0]!.password).toBe("fixture-secret");
    clients[0]!.emit("connect");
    clients[0]!.emit("clipboard", "copied");
    expect(on.connected).toHaveBeenCalledTimes(1);
    expect(on.clipboard).toHaveBeenCalledWith("copied");
  });

  it("opens a VPS's tunnel for this conversation first", async () => {
    await connectDesktop(document.createElement("div"), "vps/scout", { threadId: "thread", signal: new AbortController().signal, events: events() });
    expect(asked).toEqual(["POST /api/bots/scout/computer/join?threadId=thread", "GET /api/desktop-viewer/vps/scout"]);
  });

  it("refuses a target the proxy does not serve, before any request", async () => {
    await expect(connectDesktop(document.createElement("div"), "../api/secret", { signal: new AbortController().signal, events: events() }))
      .rejects.toMatchObject({ invalid: true });
    expect(asked).toEqual([]);
  });

  it("a viewer the server refuses is unreachable, not a hang", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 409 })));
    await expect(connectDesktop(document.createElement("div"), "local/shared", { signal: new AbortController().signal, events: events() }))
      .rejects.toBeInstanceOf(DesktopUnreachable);
  });

  it("a desktop that never answers is given up after 15 seconds, and says so once", async () => {
    vi.useFakeTimers();
    const on = events();
    await connectDesktop(document.createElement("div"), "local/shared", { signal: new AbortController().signal, events: on });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(clients[0]!.disconnected).toBe(1);
    expect(on.disconnected).toHaveBeenCalledTimes(1);
  });

  it("goes quiet once the viewer has left", async () => {
    vi.useFakeTimers();
    const left = new AbortController();
    const on = events();
    await connectDesktop(document.createElement("div"), "local/shared", { signal: left.signal, events: on });
    left.abort();
    clients[0]!.emit("connect");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(on.connected).not.toHaveBeenCalled();
    expect(on.disconnected).not.toHaveBeenCalled();
  });

  it("types text as keysyms, Latin and not", () => {
    const sent: number[] = [];
    typeOnDesktop({ sendKey: (keysym: number) => sent.push(keysym) } as never, "a\n\tП");
    expect(sent).toEqual([0x61, 0xff0d, 0xff09, 0x0100041f]);
  });
});

describe("pasting into a desktop", () => {
  // The canvas noVNC types from sits inside the screen; its own key listener stands in for noVNC's.
  async function desktop(platform: string, leave = new AbortController()) {
    window.ogb = { platform } as typeof window.ogb;
    const screen = document.createElement("div");
    const canvas = screen.appendChild(document.createElement("canvas"));
    const forwarded: string[] = [];
    canvas.addEventListener("keydown", (event) => forwarded.push(event.key));
    await connectDesktop(screen, "local/shared", { signal: leave.signal, events: events() });
    const client = clients[0]!;
    const press = (key: string, init: KeyboardEventInit = {}) =>
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    const paste = (text: string) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => type === "text/plain" ? text : "" } });
      canvas.dispatchEvent(event);
      return event;
    };
    const lift = (code: string) => canvas.dispatchEvent(new KeyboardEvent("keyup", { code, bubbles: true }));
    return { client, forwarded, press, lift, paste };
  }

  it("⌘V on a Mac puts the Mac's text on the desktop's clipboard and presses Ctrl+V there, not ⌘", async () => {
    const { client, forwarded, press, lift, paste } = await desktop("darwin");
    press("Meta", { code: "MetaLeft", metaKey: true });
    press("v", { code: "KeyV", metaKey: true });
    lift("KeyV"); // the app's Edit menu can deliver the paste after V is up
    const event = paste("from the Mac");
    expect(forwarded).toEqual(["Meta"]);
    expect(event.defaultPrevented).toBe(true);
    expect(client.pasted).toEqual(["from the Mac"]);
    expect(client.keys).toEqual([[0xffe3, "ControlLeft", true], [0xffe9, "MetaLeft", false], [0x76, "KeyV"], [0xffe3, "ControlLeft", false]]);
  });

  it("Ctrl+V elsewhere pastes the same way, leaving the held Ctrl to the person's own release", async () => {
    const { client, forwarded, press, paste } = await desktop("win32");
    press("Control", { code: "ControlLeft", ctrlKey: true });
    press("v", { code: "KeyV", ctrlKey: true });
    paste("from Windows");
    expect(forwarded).toEqual(["Control"]);
    expect(client.pasted).toEqual(["from Windows"]);
    expect(client.keys).toEqual([[0xffe3, "ControlLeft", true], [0x76, "KeyV"]]);
  });

  it("once ⌘ is let go, a paste from the menu presses the whole Ctrl+V", async () => {
    const { client, press, lift, paste } = await desktop("darwin");
    press("Meta", { code: "MetaLeft", metaKey: true });
    lift("MetaLeft");
    paste("menu");
    expect(client.keys).toEqual([[0xffe3, "ControlLeft", true], [0x76, "KeyV"], [0xffe3, "ControlLeft", false]]);
  });

  it("a clipboard with no text still presses Ctrl+V, so the desktop pastes its own clipboard as before", async () => {
    const { client, paste } = await desktop("linux");
    paste("");
    expect(client.pasted).toEqual([]);
    expect(client.keys).toEqual([[0xffe3, "ControlLeft", true], [0x76, "KeyV"], [0xffe3, "ControlLeft", false]]);
  });

  it("the V key pastes on a non-Latin layout too, but a Latin layout's other letter there stays a key", async () => {
    const { client, forwarded, press, paste } = await desktop("win32");
    press("м", { code: "KeyV", ctrlKey: true }); // Russian layout
    press("k", { code: "KeyV", ctrlKey: true }); // Dvorak: Ctrl+K, not a paste
    paste("Привет");
    expect(forwarded).toEqual(["k"]);
    expect(client.pasted).toEqual(["Привет"]);
  });

  it("other shortcuts still reach the desktop as keys: Ctrl+V on a Mac, ⌘⇧V", async () => {
    const { client, forwarded, press } = await desktop("darwin");
    press("v", { code: "KeyV", ctrlKey: true });
    press("V", { code: "KeyV", metaKey: true, shiftKey: true });
    expect(forwarded).toEqual(["v", "V"]);
    expect(client.keys).toEqual([]);
  });

  it("a view-only desktop gets nothing", async () => {
    const { client, paste } = await desktop("darwin");
    client.viewOnly = true;
    paste("secret");
    expect(client.pasted).toEqual([]);
    expect(client.keys).toEqual([]);
  });

  it("stops once the viewer has left", async () => {
    const leave = new AbortController();
    const { client, forwarded, press, paste } = await desktop("darwin", leave);
    leave.abort();
    press("v", { code: "KeyV", metaKey: true });
    paste("late");
    expect(forwarded).toEqual(["v"]);
    expect(client.pasted).toEqual([]);
  });
});

describe("noVNC's H.264 probe", () => {
  class FakeDecoder {
    static support: Promise<VideoDecoderSupport> = Promise.resolve({ supported: true });
    static flushes = true;
    static made: FakeDecoder[] = [];
    static isConfigSupported(): Promise<VideoDecoderSupport> {
      return FakeDecoder.support;
    }
    state: CodecState = "unconfigured";
    constructor(private readonly init: VideoDecoderInit) {
      FakeDecoder.made.push(this);
    }
    configure(): void {
      this.state = "configured";
    }
    flush(): Promise<void> {
      return FakeDecoder.flushes ? Promise.resolve().then(() => this.init.output({} as VideoFrame)) : new Promise<void>(() => {});
    }
    close(): void {
      this.state = "closed";
    }
  }

  // noVNC 1.7's top-level probe, reduced: H.264 counts only if the config is supported and a flushed frame came out.
  async function probe(): Promise<boolean> {
    const config = { codec: "avc1.42401f", codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true };
    if (!(await VideoDecoder.isConfigSupported(config)).supported) return false;
    let frame = false;
    const decoder = new VideoDecoder({ output: () => { frame = true; }, error: () => {} });
    decoder.configure(config);
    try {
      await decoder.flush();
    } catch {
      return false;
    }
    return frame;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    FakeDecoder.support = Promise.resolve({ supported: true });
    FakeDecoder.flushes = true;
    FakeDecoder.made = [];
    vi.stubGlobal("VideoDecoder", FakeDecoder);
  });

  it("ends in two seconds without H.264 where flush() never settles, and frees that decoder", async () => {
    FakeDecoder.flushes = false;
    const restore = limitDecoderProbe(2_000);
    const probed = probe();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(probed).resolves.toBe(false);
    expect(FakeDecoder.made[0]!.state).toBe("closed");
    restore();
  });

  it("ends in two seconds without H.264 where the support query never answers", async () => {
    FakeDecoder.support = new Promise(() => {});
    const restore = limitDecoderProbe(2_000);
    const probed = probe();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(probed).resolves.toBe(false);
    restore();
  });

  it("keeps H.264, and the decoder open, where WebCodecs answers", async () => {
    const restore = limitDecoderProbe(2_000);
    await expect(probe()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeDecoder.made[0]!.state).toBe("configured");
    restore();
  });

  it("leaves every other decoder alone meanwhile, such as a phone stream's", async () => {
    FakeDecoder.flushes = false;
    FakeDecoder.support = new Promise((resolve) => setTimeout(() => resolve({ supported: true }), 2_100));
    const restore = limitDecoderProbe(2_000);
    const stream = { codec: "avc1.64002a", optimizeForLatency: true };
    const asked = VideoDecoder.isConfigSupported(stream);
    const decoder = new VideoDecoder({ output: () => {}, error: () => {} });
    decoder.configure(stream);
    let settled = false;
    void decoder.flush().finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_100);
    await expect(asked).resolves.toEqual({ supported: true });
    expect(settled).toBe(false);
    expect(FakeDecoder.made[0]!.state).toBe("configured");
    restore();
  });

  it("puts WebCodecs back as it was", () => {
    const { configure, flush } = FakeDecoder.prototype;
    const { isConfigSupported } = FakeDecoder;
    limitDecoderProbe(2_000)();
    expect(FakeDecoder.prototype.configure).toBe(configure);
    expect(FakeDecoder.prototype.flush).toBe(flush);
    expect(FakeDecoder.isConfigSupported).toBe(isConfigSupported);
  });
});
