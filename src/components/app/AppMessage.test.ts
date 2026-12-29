// @vitest-environment happy-dom
// happy-dom runs no script in the frame, so the View is played by message events from the frame's window.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BotEditorStore, type Message, type useStore } from "@/state/store";
import { ROOM_VIEW_ONLY, type AppDocument, type AppPayload } from "../../../shared/app";
import { APP_SAMPLES, MCP_APP_SAMPLES } from "../../../shared/app-samples";
import { botHtmlDocument, mcpAppDocument, ROOM_CAN } from "../../../shared/app-frame/document";
import { getDraft, getDraftAttachments, setDraft, setDraftAttachments } from "@/lib/drafts";
import { onRowGrown } from "@/lib/row-growth";
import { createAppPool, type AppPool } from "./app-pool";
import { AppMessage, forgetAppRows } from "./AppMessage";
import { fitHeights } from "./fit-heights";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const counter = APP_SAMPLES.counter!;
const excalidraw = MCP_APP_SAMPLES.excalidraw!;

const htmlPayload = (more: Partial<AppPayload> = {}): AppPayload => ({
  v: 1, source: "html", title: counter.title, doc: "d0", rev: 0, bytes: 1234, height: 200, border: true,
  network: { connect: ["https://cdnjs.cloudflare.com"], resources: ["https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"] },
  ...more,
});
const mcpPayload = (more: Partial<AppPayload> = {}): AppPayload => ({
  v: 1, source: "mcp", title: "Create view", doc: "x0", rev: 0, bytes: 432_000, border: true,
  network: { connect: ["https://esm.sh"], resources: ["https://esm.sh"], refused: ["http://localhost:8080", "https://example.com/path"] },
  mcp: { server: "excalidraw", serverTitle: "Excalidraw", tool: "create_view", resourceUri: excalidraw.resourceUri },
  ...more,
});
const row = (app: AppPayload | undefined, id = "a1"): Message => ({ id, role: "bot", kind: "app", at: 1, text: "[App] Coffee counter\nCups of coffee today", app });

const htmlDoc = (rev = 0, html = counter.html): AppDocument => botHtmlDocument({ messageId: "a1", rev, html });
const mcpDoc = (more: Partial<Parameters<typeof mcpAppDocument>[0]> = {}): AppDocument => mcpAppDocument({
  messageId: "a1", rev: 0, html: excalidraw.html, network: { connect: ["https://esm.sh"], resources: ["https://esm.sh"] },
  tool: excalidraw.tool, toolInput: excalidraw.toolInput, toolResult: excalidraw.toolResult,
  can: { serverTools: true, serverResources: true, message: true, openLinks: true, modelContext: true }, ...more,
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const dispatch = vi.fn();
const flushBotPatches = vi.fn(async () => null);
const store = { state: {}, dispatch, flushBotPatches } as unknown as ReturnType<typeof useStore>;

let host: HTMLDivElement;
let root: Root;
let pool: AppPool;

const view = (message: Message, room?: boolean, groupId?: string) => createElement(BotEditorStore, {
  value: store,
  children: createElement(AppMessage, { botId: "pepper", botName: "Pepper", threadId: "t1", message, pool, ...(room ? { room } : {}), ...(groupId ? { groupId } : {}) }),
});
const mount = async (message: Message, room?: boolean, groupId?: string) => {
  await act(async () => { root.render(view(message, room, groupId)); });
  await settle();
};
/** Let fetches, pool grants and effects run. */
const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
const find = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const button = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((element) => element.textContent?.trim() === label || element.getAttribute("aria-label") === label);
const frame = () => find<HTMLIFrameElement>("iframe")!;
/** The View speaks: a message event whose source is the frame's window. */
const fromView = (data: unknown) => act(async () => {
  window.dispatchEvent(new MessageEvent("message", { data, source: frame().contentWindow as unknown as MessageEventSource }));
  await new Promise((resolve) => setTimeout(resolve, 0));
});
/** What the host posted to the View. */
let toView: any[] = [];
function listen() {
  toView = [];
  vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation((message: unknown) => { toView.push(message); });
}
async function handshake() {
  listen();
  await fromView({ jsonrpc: "2.0", id: "init", method: "ui/initialize", params: {} });
  await fromView({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
}
/** The person clicks into the frame. */
async function engage() {
  await act(async () => {
    frame().dispatchEvent(new Event("pointerenter"));
    frame().focus();
    window.dispatchEvent(new Event("blur"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
const posts = (match: string) => fetchMock.mock.calls.filter(([path, init]) => path.includes(match) && init?.method === "POST").map(([, init]) => JSON.parse(String(init!.body)));

beforeEach(() => {
  fetchMock.mockReset();
  dispatch.mockReset();
  flushBotPatches.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("ogb", { openExternal: vi.fn(async () => true) });
  // happy-dom's observer never reports: without one, a row counts as in view
  vi.stubGlobal("IntersectionObserver", undefined);
  pool = createAppPool({ limit: 3 });
  forgetAppRows();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a page in the reply (fit)", () => {
  /** The reply column, as wide as on a desktop: happy-dom lays nothing out. */
  let width = 760;
  beforeEach(() => {
    width = 760;
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, htmlDoc()) : json(202, { ok: true }));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    document.documentElement.removeAttribute("data-skin");
  });
  const box = () => find<HTMLElement>("[data-app-box]")!.style.height;
  /** happy-dom fires the frame's load at once, before any View could talk: no frames are drawn while `work` runs, as in a
   * browser where the helper talks while the page parses. */
  const noFrames = async (work: () => Promise<void>) => {
    const raf = window.requestAnimationFrame;
    vi.stubGlobal("requestAnimationFrame", () => 0);
    try { await work(); } finally { vi.stubGlobal("requestAnimationFrame", raf); }
  };
  /** A reload: what the rows kept in memory goes; what this browser stored stays. */
  const forgetAppRowsInMemoryOnly = () => {
    const keep = vi.spyOn(fitHeights, "clear").mockImplementation(() => {});
    forgetAppRows();
    keep.mockRestore();
  };
  const remount = async (message: Message) => {
    act(() => root.unmount());
    root = createRoot(host);
    await mount(message);
  };

  it("has no card, header or toolbar, only an Open button, and an older payload without fit keeps the card", () => {
    const markup = renderToStaticMarkup(view(row(htmlPayload({ fit: true, height: undefined }))));
    expect(markup).toContain("data-app-fit");
    expect(markup).not.toContain("Page made by Pepper");
    expect(markup).not.toContain("rounded-2xl bg-composer");
    // A new row about to load, whose size nothing knows: it takes no room until its frame says it.
    expect(markup).toContain("height:0");
    // The bot's height is a hint for the unseen frame, never room taken in the reply.
    expect(renderToStaticMarkup(view(row(htmlPayload({ fit: true, height: 300 }))))).toContain("height:0");
    expect(renderToStaticMarkup(view(row(htmlPayload())))).toContain("Page made by Pepper");
  });

  it("loads unseen at the bot's height when it gave one, and goes in at the height its frame says", async () => {
    await noFrames(async () => {
      await mount(row(htmlPayload({ fit: true, height: 300 })));
      expect(box()).toBe("0px");
      expect(frame().style.height).toBe("300px");
      await handshake();
    });
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 412 } });
    expect(box()).toBe("412px");
  });

  it("with nothing knowing its size, goes in once at the size its frame says, with no step and no clock", async () => {
    // In a browser the page's helper starts talking while the page parses, before its load: frames wait until then.
    const raf = window.requestAnimationFrame;
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"], shouldAdvanceTime: true });
    try {
      await mount(row(htmlPayload({ fit: true, height: undefined })));
      await handshake();
      vi.stubGlobal("requestAnimationFrame", raf);
      await act(async () => { vi.advanceTimersByTime(10_000); });
    } finally { vi.useRealTimers(); }
    expect(box()).toBe("0px");
    expect(find("[data-page-frame]")!.hasAttribute("inert")).toBe(true);
    expect(find("[data-page-skeleton]")).toBeNull();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 240 } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(box()).toBe("240px");
    expect(find("[data-page-frame]")!.className).toContain("opacity-100");
    expect(find("[data-page-frame]")!.hasAttribute("inert")).toBe(false);
  });

  it("a page that never says its size goes in at its starting height once loaded, drawn and quiet for a while", async () => {
    const queued: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => queued.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const draw = (n: number) => act(async () => { for (let i = 0; i < n; i++) for (const callback of queued.splice(0)) callback(0); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      await mount(row(htmlPayload({ fit: true, height: undefined })));
      await handshake();
      queued.splice(0);
      await act(async () => { frame().dispatchEvent(new Event("load")); });
      await draw(5);
      expect(box()).toBe("0px");
      await act(async () => { vi.advanceTimersByTime(799); });
      expect(box()).toBe("0px");
      await act(async () => { vi.advanceTimersByTime(1); });
    } finally { vi.useRealTimers(); }
    expect(box()).toBe("160px");
    expect(find("[data-page-frame]")!.className).toContain("opacity-100");
  });

  it("a size said just after the load goes in once at that size, never first at the starting height", async () => {
    const queued: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => queued.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const draw = (n: number) => act(async () => { for (let i = 0; i < n; i++) for (const callback of queued.splice(0)) callback(0); });
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await handshake();
    queued.splice(0);
    await act(async () => { frame().dispatchEvent(new Event("load")); });
    const seen: string[] = [];
    for (let i = 0; i < 8; i++) { await draw(1); seen.push(box()); }
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 256 } });
    await draw(2);
    seen.push(box());
    expect(seen.filter((height) => height !== "0px")).toEqual(["256px"]);
  });

  it("opens again at the height it said in this browser, for the same width, theme and text size only", async () => {
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 256 } });
    // Drawn again (a reload, the pool giving the frame back): at its height at once, shown, before the page says anything.
    forgetAppRowsInMemoryOnly();
    await remount(row(htmlPayload({ fit: true, height: undefined })));
    expect(box()).toBe("256px");
    expect(find("[data-page-frame]")!.className).toContain("opacity-100");
    expect(find("[data-page-skeleton]")).toBeNull();
    // Another width, or another skin: not known there.
    await noFrames(async () => {
      width = 390;
      await remount(row(htmlPayload({ fit: true, height: undefined })));
      expect(box()).toBe("0px");
      width = 760;
      document.documentElement.setAttribute("data-skin", "paper");
      await remount(row(htmlPayload({ fit: true, height: undefined })));
      expect(box()).toBe("0px");
    });
  });

  it("drawn again at another width, opens at the height it said there, not at the one it last had", async () => {
    let resized = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        const callback = this.callback;
        if (element.hasAttribute("data-app")) resized = () => callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    });
    const turnTo = (to: number) => act(async () => { width = to; resized(); });
    const says = (height: number) => fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } });
    pool = createAppPool({ limit: 1 });
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await handshake();
    await turnTo(390);
    await says(900);
    await turnTo(760);
    await says(256);
    expect(box()).toBe("256px");

    const other = pool.acquire("t1:other", { evict: async () => {} });
    await settle();
    await fromView({ jsonrpc: "2.0", id: toView.find((message) => message.method === "ui/resource-teardown").id, result: {} });
    expect(await other).toBe(true);
    await settle();
    expect(find("[data-page-skeleton]")).not.toBeNull();
    expect(box()).toBe("256px");
    await turnTo(390);
    expect(box()).toBe("900px");
    await turnTo(500);
    expect(box(), "never seen this wide: the last one it had, rather than nothing").toBe("256px");
  });

  it("a known page going in above the reading place moves nothing: its first size is not a change", async () => {
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 256 } });
    act(() => root.unmount());
    const scroller = document.createElement("div");
    scroller.className = "glass-scroller";
    document.body.appendChild(scroller);
    scroller.appendChild(host);
    const grown = vi.fn();
    onRowGrown(scroller, grown);
    forgetAppRowsInMemoryOnly();
    root = createRoot(host);
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    expect(box()).toBe("256px");
    expect(grown).not.toHaveBeenCalled();
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 300 } });
    expect(grown.mock.calls).toEqual([[find("[data-app]"), 44]]);
    act(() => root.unmount());
    document.body.appendChild(host);
    scroller.remove();
    root = createRoot(host);
  });

  it("opens bigger on a click in the page the person made, never on the page's own say, and gives the keyboard back to its open button", async () => {
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 300 } });
    const open = { jsonrpc: "2.0", method: "mausbot/notifications/open", params: {} };
    await fromView(open);
    expect(find("[data-page-fullscreen]")).toBeNull();
    await engage();
    await fromView(open);
    expect(document.querySelector("[data-page-fullscreen]")).not.toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.querySelector("[data-page-fullscreen]")).toBeNull();
    expect(document.activeElement).toBe(find("[data-page-open]"));
  });

  it("leaves the keyboard in the message box when the person had moved on to it before the page closed", async () => {
    const box = document.body.appendChild(document.createElement("textarea"));
    await mount(row(htmlPayload({ fit: true, height: undefined })));
    await act(async () => { find<HTMLButtonElement>("[data-page-open]")!.click(); });
    box.focus();
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-page-close]")!.click(); });
    expect(document.querySelector("[data-page-fullscreen]")).toBeNull();
    expect(document.activeElement).toBe(box);
    box.remove();
  });

  it("grows to the page's own height past the card's cap, opens again at it, and paints on the chat's background", async () => {
    document.documentElement.style.setProperty("--color-app", "#121212");
    document.documentElement.style.setProperty("--color-composer", "#1f1f1f");
    try {
      await mount(row(htmlPayload({ fit: true, height: undefined })));
      expect(find("[data-page-tools]")).toBeNull();
      await handshake();
      const init = toView.find((message) => message.id === "init");
      expect(init.result.hostContext.styles.variables["--color-background-primary"]).toBe("#121212");
      expect(init.result.hostContext.containerDimensions.maxHeight).toBe(20_000);
      await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 1400 } });
      expect(box()).toBe("1400px");
      expect(frame().style.height).toBe("1400px");
      await remount(row(htmlPayload({ fit: true, height: undefined })));
      expect(box()).toBe("1400px");
    } finally {
      document.documentElement.style.removeProperty("--color-app");
      document.documentElement.style.removeProperty("--color-composer");
    }
  });
});

describe("the row before its frame runs", () => {
  it("draws its chrome to markup: title, who made it, info and Reload, and a box at its height", () => {
    const markup = renderToStaticMarkup(view(row(htmlPayload())));
    expect(markup).toContain('data-app="a1"');
    expect(markup).toContain("Coffee counter");
    expect(markup).toContain("Page made by Pepper");
    expect(markup).toContain('aria-label="About this app"');
    expect(markup).toContain('aria-label="Reload app"');
    expect(markup).toContain("height:200px");
    expect(markup).not.toContain("<iframe");
  });

  it("names the server an MCP app came from", () => {
    expect(renderToStaticMarkup(view(row(mcpPayload())))).toContain("App from Excalidraw");
  });

  it("shows the last change the card made itself, so a reopened conversation does not look unsent (#4532)", async () => {
    expect(renderToStaticMarkup(view(row(mcpPayload())))).not.toContain("data-app-done");
    const done = { tool: "Create issue", text: "Created issue #12", url: "https://github.com/o/r/issues/12", at: 2 };
    const markup = renderToStaticMarkup(view(row(mcpPayload({ done }))));
    expect(markup).toContain("Done: Create issue · Created issue #12");
    expect(markup.indexOf("data-app-done")).toBeGreaterThan(markup.indexOf("data-app-box"));
    expect(renderToStaticMarkup(view(row(mcpPayload({ done: { tool: "Create issue", at: 2 } }))))).not.toMatch(/data-app-done[^]*<button/);
    await mount(row(mcpPayload({ done })));
    await act(async () => { find<HTMLButtonElement>("[data-app-done] button")!.click(); });
    expect((window as unknown as { ogb: { openExternal: ReturnType<typeof vi.fn> } }).ogb.openExternal).toHaveBeenCalledWith("https://github.com/o/r/issues/12");
  });

  it("reads as its text when there is no payload", () => {
    const markup = renderToStaticMarkup(view(row(undefined)));
    expect(markup).not.toContain("data-app=");
    expect(markup).toContain("Cups of coffee today");
  });

  it("says why a live page stopped updating, and that its bot was asked to fix it, only while it is live", () => {
    const held = { reason: "page-too-large" as const, detail: "index.html is 3000000 bytes", since: 1 };
    const strip = (app: AppPayload) => /data-app-strip[^>]*>(.*?)<\/div>/.exec(renderToStaticMarkup(view(row(app))))?.[1] ?? "";
    expect(strip(htmlPayload({ live: true, liveHeld: held }))).toContain("This page stopped updating: its index.html is over 2 MB.");
    expect(strip(htmlPayload({ live: true, liveHeld: held }))).not.toContain("Pepper");
    expect(strip(htmlPayload({ live: true, liveHeld: { ...held, reason: "missing", told: 2 } })))
      .toContain("This page stopped updating: its folder was moved or deleted. Pepper was asked to fix it.");
    expect(renderToStaticMarkup(view(row(htmlPayload({ liveHeld: held }))))).not.toContain("stopped updating");
  });

  it("shows its text and why when nothing could be stored", () => {
    const markup = renderToStaticMarkup(view(row(htmlPayload({ doc: "", blocked: "too-large" }))));
    expect(markup).toContain('data-app-state="unavailable"');
    expect(markup).toContain("This app is too large to store");
    expect(markup).toContain("Cups of coffee today");
    expect(markup).not.toContain('aria-label="Reload app"');
  });
});

describe("a bot's page", () => {
  beforeEach(() => {
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, htmlDoc()) : json(202, { ok: true }));
  });

  it("mounts the document it fetched, verbatim, in the sandboxed frame", async () => {
    await mount(row(htmlPayload()));
    expect(fetchMock.mock.calls[0]![0]).toBe(`/api/threads/t1/messages/a1/app?origin=${encodeURIComponent(window.location.origin)}`);
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("live");
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame().hasAttribute("allow")).toBe(false);
    expect(frame().getAttribute("srcdoc")).toBe(htmlDoc().srcdoc);
    expect(pool.live()).toEqual(["t1:a1"]);
  });

  it("shows a frameless page as part of the chat: no card around it, still in the sandboxed frame, with its title and tools", async () => {
    await mount(row(htmlPayload({ border: false })));
    expect(find("[data-app] > div")!.className).not.toContain("rounded-3xl");
    expect(find("[data-app-box]")!.className).not.toContain("border-t");
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(find("[data-app]")!.textContent).toContain("Coffee counter");
    expect(button("Reload app")).toBeTruthy();
  });

  it("lists what the frame may reach, its size, and what is always off", async () => {
    await mount(row(htmlPayload()));
    await act(async () => button("About this app")!.click());
    const info = find("[data-app-info]")!;
    expect(info.textContent).toContain("https://cdnjs.cloudflare.com, https://fonts.googleapis.com");
    expect(info.textContent).toContain("1.2 KB");
    expect(info.textContent).toContain("Camera, microphone, location, clipboard, pop-ups and downloads");
    expect(button("About this app")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("puts mausbot.send in the person's message box as a draft, only while they use it, and sends nothing itself", async () => {
    const composer = document.createElement("div");
    composer.dataset.tour = "composer";
    composer.appendChild(document.createElement("textarea"));
    document.body.appendChild(composer);
    try {
      await mount(row(htmlPayload()));
      await handshake();
      const ask = { jsonrpc: "2.0", id: "m1", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "I have had 3 cups." }] } };
      await fromView(ask);
      expect(toView.find((message) => message.id === "m1")).toMatchObject({ error: { code: -32000 } });
      expect(getDraft(localStorage, "bot:pepper:t1")).toBe("");
      await engage();
      await fromView({ ...ask, id: "m2" });
      await settle();
      expect(posts("/messages")).toEqual([]);
      expect(flushBotPatches).not.toHaveBeenCalled();
      expect(getDraft(localStorage, "bot:pepper:t1")).toBe("I have had 3 cups.");
      expect(document.activeElement).toBe(composer.querySelector("textarea"));
      expect(toView.find((message) => message.id === "m2")).toEqual({ jsonrpc: "2.0", id: "m2", result: {} });
    } finally {
      composer.remove();
      setDraft(localStorage, "bot:pepper:t1", "");
    }
  });

  it("keeps what the page says it shows for the model, and follows its height", async () => {
    await mount(row(htmlPayload()));
    await handshake();
    await fromView({ jsonrpc: "2.0", id: "c1", method: "ui/update-model-context", params: { content: [{ type: "text", text: "3 cups" }] } });
    await settle();
    expect(posts("/apps/a1/context")).toEqual([{ threadId: "t1", content: [{ type: "text", text: "3 cups" }] }]);
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 333 } });
    expect(find<HTMLElement>("[data-app-box]")!.style.height).toBe("333px");
    expect(frame().style.height).toBe("333px");
  });

  it("in a room, shows the page to everyone as a card that opens with Point but no Share, and the page sends nothing for anyone", async () => {
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, botHtmlDocument({ messageId: "a1", rev: 0, html: counter.html, room: true })) : json(202, { ok: true }));
    await mount(row(htmlPayload()), true);
    expect(find("[data-app]")!.hasAttribute("data-app-room")).toBe(true);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame().getAttribute("srcdoc")).toContain("var room = true;");
    expect(find("[data-page-tools]")).toBeNull();
    await handshake();
    await engage();
    await fromView({ jsonrpc: "2.0", id: "m1", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "I have had 3 cups." }] } });
    await fromView({ jsonrpc: "2.0", id: "c1", method: "ui/update-model-context", params: { content: [{ type: "text", text: "3 cups" }] } });
    await settle();
    expect(toView.find((message) => message.id === "m1")).toEqual({ jsonrpc: "2.0", id: "m1", error: { code: -32000, message: ROOM_VIEW_ONLY } });
    expect(toView.find((message) => message.id === "c1")).toEqual({ jsonrpc: "2.0", id: "c1", error: { code: -32000, message: ROOM_VIEW_ONLY } });
    expect(posts("/messages")).toEqual([]);
    expect(posts("/context")).toEqual([]);
    await act(async () => { button("Open page")!.click(); });
    const opened = Array.from(document.body.querySelectorAll<HTMLButtonElement>("[role=dialog][data-page-fullscreen] button"), (element) => element.textContent?.trim() || element.getAttribute("aria-label"));
    expect(opened).toContain("Point");
    expect(opened).toContain("Close full screen");
    expect(opened).not.toContain("Share");
  });

  it("in a room, lets the person cite text selected in a full-screen page above the dialog and saves to the room draft", async () => {
    setDraftAttachments(localStorage, "group:g1:t1", []);
    try {
      fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, botHtmlDocument({ messageId: "a1", rev: 0, html: counter.html, room: true })) : json(202, { ok: true }));
      await mount(row(htmlPayload()), true, "g1");
      await handshake();
      await act(async () => { button("Open page")!.click(); });
      const wideFrame = document.body.querySelector<HTMLIFrameElement>("[role=dialog][data-page-fullscreen] iframe")!;
      expect(wideFrame).toBeTruthy();
      const sendFromWide = (data: unknown) => act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data, source: wideFrame.contentWindow as unknown as MessageEventSource }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await sendFromWide({ jsonrpc: "2.0", id: "w-init", method: "ui/initialize", params: {} });
      await sendFromWide({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      await act(async () => {
        wideFrame.dispatchEvent(new Event("pointerenter"));
        wideFrame.focus();
        window.dispatchEvent(new Event("blur"));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await sendFromWide({ jsonrpc: "2.0", method: "mausbot/notifications/selection", params: { text: "Cups of coffee", left: 10, bottom: 20 } });
      const citeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="Cite selected text"]')!;
      expect(citeBtn).toBeTruthy();
      expect(citeBtn.className).toContain("z-[60]");
      await act(async () => { citeBtn.click(); });
      const editor = document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Comment on citation"]')!;
      expect(editor).toBeTruthy();
      expect(editor.className).toContain("z-[60]");
      const saveBtn = Array.from(editor.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Save")!;
      await act(async () => { saveBtn.click(); });
      const saved = getDraftAttachments(localStorage, "group:g1:t1");
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        kind: "citation",
        quote: "Cups of coffee",
        source: { ownerType: "group", ownerId: "g1", threadId: "t1", messageId: "a1" },
      });
      expect(document.body.querySelector("[role=dialog][data-page-fullscreen]")).toBeNull();
    } finally {
      setDraftAttachments(localStorage, "group:g1:t1", []);
    }
  });

  it("does not offer Cite for an MCP app shown in a room", async () => {
    fetchMock.mockImplementation(async () => json(200, mcpDoc({ can: ROOM_CAN, room: true })));
    await mount(row(mcpPayload()), true, "g1");
    await handshake();
    await engage();
    await fromView({ jsonrpc: "2.0", method: "mausbot/notifications/selection", params: { text: "Excalidraw", left: 10, bottom: 20 } });
    expect(document.body.querySelector('button[aria-label="Cite selected text"]')).toBeNull();
  });

  it("opens a link the person clicked through the desktop's browser", async () => {
    await mount(row(htmlPayload()));
    await handshake();
    await engage();
    await fromView({ jsonrpc: "2.0", id: "l1", method: "ui/open-link", params: { url: "https://example.com/a" } });
    expect((window as unknown as { ogb: { openExternal: ReturnType<typeof vi.fn> } }).ogb.openExternal).toHaveBeenCalledWith("https://example.com/a");
  });

  it("update_html mounts the new page at the same height, after the old one is asked to go", async () => {
    await mount(row(htmlPayload()));
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 260 } });
    const old = frame();
    const oldView = toView;
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, htmlDoc(1, counter.html.replace("Cups of coffee today", "Cups today"))) : json(202, {}));
    await act(async () => { root.render(view(row(htmlPayload({ doc: "d1", rev: 1 })))); });
    await settle();
    // the old View was asked to tear down; answer it
    const teardown = oldView.find((message) => message.method === "ui/resource-teardown");
    expect(teardown).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", id: teardown.id, result: {} }, source: old.contentWindow as unknown as MessageEventSource }));
    });
    await settle();
    expect(frame()).not.toBe(old);
    expect(frame().getAttribute("srcdoc")).toContain("Cups today");
    expect(find<HTMLElement>("[data-app-box]")!.style.height).toBe("260px");
  });

  it("folds to its header when the View asks to be closed, and opens again", async () => {
    await mount(row(htmlPayload()));
    await handshake();
    await fromView({ jsonrpc: "2.0", method: "ui/notifications/request-teardown", params: {} });
    const request = toView.find((message) => message.method === "ui/resource-teardown");
    await fromView({ jsonrpc: "2.0", id: request.id, result: {} });
    await settle();
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("collapsed");
    expect(find("iframe")).toBeNull();
    expect(pool.live()).toEqual([]);
    await act(async () => button("Open again")!.click());
    await settle();
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("live");
  });

  it("says why when its page is not stored here", async () => {
    fetchMock.mockImplementation(async () => json(404, { error: "This app's page is not stored on this computer." }));
    await mount(row(htmlPayload()));
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("unavailable");
    expect(find("[data-app-strip]")!.textContent).toContain("This app's page is not stored on this computer.");
  });

  it("offers to reconnect when the server did not answer", async () => {
    fetchMock.mockImplementation(async () => { throw new TypeError("Failed to fetch"); });
    await mount(row(htmlPayload()));
    expect(find("[data-app-strip]")!.textContent).toContain("Reconnect to use this app");
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, htmlDoc()) : json(202, {}));
    await act(async () => button("Try again")!.click());
    await settle();
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("live");
    expect(find("[data-app-strip]")).toBeNull();
  });
});

describe("an MCP app", () => {
  it("hands a write the bot's level declines straight back to the View, with no card of its own", async () => {
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, mcpDoc())
      : json(403, { error: { code: -32000, message: "This bot asks before it changes anything, so its apps can only look." } }));
    await mount(row(mcpPayload()));
    await handshake();
    // the tool's input and result reach the View right after it initialized, once
    expect(toView.filter((message) => message.method === "ui/notifications/tool-input")).toHaveLength(1);
    expect(toView.find((message) => message.method === "ui/notifications/tool-result").params).toMatchObject(excalidraw.toolResult);
    await engage();
    await fromView({ jsonrpc: "2.0", id: "t1", method: "tools/call", params: { name: "export_to_excalidraw", arguments: {} } });
    await settle();
    expect(posts("/rpc")).toHaveLength(1);
    expect(posts("/rpc")[0]).not.toHaveProperty("confirmed");
    expect(toView.find((message) => message.id === "t1")).toMatchObject({ error: { code: -32000 } });
    expect(button("Allow")).toBeFalsy();
    expect(find("[data-app-strip]")).toBeNull();
  });

  it("says sign in again when its server signed the person out", async () => {
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, mcpDoc())
      : json(401, { error: { code: -32000, message: "Sign in to Excalidraw again" }, signIn: { server: "excalidraw" } }));
    await mount(row(mcpPayload()));
    await handshake();
    await fromView({ jsonrpc: "2.0", id: "r1", method: "tools/list", params: {} });
    await settle();
    expect(toView.find((message) => message.id === "r1")).toEqual({ jsonrpc: "2.0", id: "r1", error: { code: -32000, message: "Sign-in needed" } });
    expect(find("[data-app-strip]")!.textContent).toContain("Sign in to Excalidraw again");
    await act(async () => button("Sign in")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: true, surface: "mcp" });
  });

  it("draws the document's own reason under a read-only frame", async () => {
    fetchMock.mockImplementation(async () => json(200, mcpDoc({
      can: { serverTools: false, serverResources: false, message: true, openLinks: true, modelContext: true },
      blocked: { reason: "server-removed", text: "Excalidraw is no longer connected" },
    })));
    await mount(row(mcpPayload()));
    expect(find("[data-app]")!.getAttribute("data-app-state")).toBe("live");
    expect(find("[data-app-strip]")!.textContent).toContain("Excalidraw is no longer connected");
  });

  it("sends what the view asks to say as the person's message, as MCP apps do", async () => {
    fetchMock.mockImplementation(async (path) => /\/app(\?|$)/.test(path) ? json(200, mcpDoc()) : json(202, { ok: true }));
    await mount(row(mcpPayload()));
    await handshake();
    await engage();
    await fromView({ jsonrpc: "2.0", id: "m1", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "Draw a cat." }] } });
    await settle();
    expect(flushBotPatches).toHaveBeenCalledWith("pepper");
    expect(posts("/api/bots/pepper/messages")).toEqual([{ threadId: "t1", sendId: expect.any(String), appMessage: { messageId: "a1", text: "Draw a cat." } }]);
    expect(getDraft(localStorage, "bot:pepper:t1")).toBe("");
  });
});
