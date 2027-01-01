// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointCardBridge, PointCardMessage } from "../../../shared/point-and-ask";
import type { ScreenPick } from "../../../shared/screen-pick";
import { setLocale } from "@/lib/i18n";

const calls = vi.hoisted(() => ({ list: [] as Array<{ path: string; init?: { method?: string; body?: unknown } }>, answer: null as null | ((path: string, init?: { method?: string }) => Promise<unknown>) }));
vi.mock("@/state/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/api")>(),
  api: (path: string, init?: { method?: string; body?: unknown }) => {
    calls.list.push({ path, init });
    return calls.answer!(path, init);
  },
}));

const { PointPopup } = await import("./PointPopup");

const PICK: ScreenPick = { kind: "screen", what: "spot", app: { name: "Notes" }, display: { width: 1440, height: 900 }, point: { x: 10, y: 10 } };
const BOTS = { bots: [{ id: "scout", name: "Scout", tasks: [] }] };

let hear: ((message: PointCardMessage) => void) | null;
let dictate: ReturnType<typeof vi.fn<(on: boolean) => void>>;
let host: HTMLDivElement;
let root: Root;

class FakeEvents {
  static made: FakeEvents[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  private opened: Array<() => void> = [];
  constructor() { FakeEvents.made.push(this); setTimeout(() => { for (const run of this.opened) run(); }, 0); }
  addEventListener(name: string, run: () => void) { if (name === "open") this.opened.push(run); }
  close() { this.closed = true; }
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const say = async (message: PointCardMessage) => { await act(async () => { hear!(message); }); await settle(); };
const capture = async (id: number) => { await say({ kind: "capture", value: { id, pick: PICK, app: "Notes", icon: null } }); await say({ kind: "picture", value: { id, error: "no-access" } }); };
const posts = (path: string) => calls.list.filter((call) => call.init?.method === "POST" && call.path.includes(path));

async function type(words: string) {
  const field = host.querySelector<HTMLTextAreaElement>("[data-point-field]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, words);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const send = async () => { await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-send]")!.click(); }); await settle(); };

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  FakeEvents.made = [];
  calls.list = [];
  calls.answer = (path) => Promise.resolve(path.startsWith("/api/bots?") ? BOTS : {});
  hear = null;
  localStorage.clear();
  const bridge: PointCardBridge = {
    listen: (callback) => { hear = callback; return () => { hear = null; }; },
    close: vi.fn(), size: vi.fn(), mode: vi.fn(), drag: vi.fn(), look: vi.fn(), allowScreen: vi.fn(), openInApp: vi.fn(), dictate: dictate = vi.fn(),
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  return act(async () => { root.render(createElement(PointPopup, { bridge })); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the Show and tell input", () => {
  it("drops everything a send still brings back once the input was closed, so the next capture starts afresh", async () => {
    const made = deferred<unknown>();
    calls.answer = (path) => (path.startsWith("/api/bots?") ? Promise.resolve(BOTS) : path.endsWith("/tasks") ? made.promise : Promise.resolve({}));
    await settle();
    await capture(1);
    await type("what is this?");
    await send();
    await say({ kind: "reset", value: undefined });
    made.resolve({ task: { threadId: "t-1" } });
    await settle();
    expect(posts("/messages")).toEqual([]);
    expect(host.querySelector("[data-point-popup]")!.getAttribute("data-mode")).toBe("input");
    expect(host.querySelectorAll("[data-point-chip]")).toHaveLength(0);
    await capture(2);
    expect([...host.querySelectorAll("[data-point-chip]")].map((chip) => chip.getAttribute("data-point-chip"))).toEqual(["2"]);
    expect(host.querySelector("[data-point-popup]")!.getAttribute("data-mode")).toBe("input");
  });

  it("asks in the bot's one quiet conversation, listening before it sends; a failed send says so once and is not shown twice on retry", async () => {
    let fail = true;
    calls.answer = (path) => {
      if (path.startsWith("/api/bots?")) return Promise.resolve(BOTS);
      if (path.endsWith("/tasks")) return Promise.resolve({ task: { threadId: "t-2" } });
      if (path.endsWith("/messages")) return fail ? Promise.reject(new Error("down")) : Promise.resolve({});
      return Promise.resolve({});
    };
    await settle();
    await capture(1);
    await type("what is this?");
    await send();
    expect(JSON.parse(String(posts("/tasks")[0]!.init!.body))).toMatchObject({ select: false, quiet: true, title: "Show and tell" });
    expect(FakeEvents.made).toHaveLength(1);
    expect(host.textContent).toContain("Could not confirm delivery. Retry safely with the same message.");
    expect(host.querySelectorAll('[data-point-line="user"]')).toHaveLength(1);
    fail = false;
    await send();
    expect(host.querySelectorAll('[data-point-line="user"]')).toHaveLength(1);
    expect(posts("/tasks")).toHaveLength(1);
  });

  it("puts what was said while drawing on the capture's chip and in the field, and sends it with the pick", async () => {
    calls.answer = (path) => {
      if (path.startsWith("/api/bots?")) return Promise.resolve(BOTS);
      if (path.endsWith("/tasks")) return Promise.resolve({ task: { threadId: "t-3" } });
      return Promise.resolve({});
    };
    await settle();
    await capture(1);
    await say({ kind: "words", value: { id: 1, said: { text: "make this bigger", words: [["make", 0, 100, null]] } } });
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("make this bigger");
    expect(host.querySelector("[data-point-said]")?.textContent).toBe("“make this bigger”");
    await send();
    const body = JSON.parse(String(posts("/messages")[0]!.init!.body)) as { pointed: Array<{ said?: unknown }> };
    expect(body.pointed[0]!.said).toEqual({ text: "make this bigger", words: [["make", 0, 100, null]] });
  });

  it("shows an area as one, previews its picture whole with nothing to choose, and sends the picture as it came", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:area");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    calls.answer = (path) => {
      if (path.startsWith("/api/bots?")) return Promise.resolve(BOTS);
      if (path.endsWith("/tasks")) return Promise.resolve({ task: { threadId: "t-area" } });
      if (path.startsWith("/api/attachments")) return Promise.resolve({ path: "/uploads/area.jpg", mime: "image/jpeg", bytes: 3 });
      return Promise.resolve({});
    };
    await settle();
    const area = { x: 200, y: 100, width: 300, height: 150 };
    const pick: ScreenPick = { ...PICK, what: "area", point: { x: 350, y: 175 }, area, pictureRect: area,
      element: { role: "AXButton", title: "Save", rect: { x: 300, y: 160, width: 80, height: 24 } } };
    await say({ kind: "capture", value: { id: 5, pick, app: "Notes", icon: null } });
    await say({ kind: "picture", value: { id: 5, bytes: new Uint8Array([7, 7, 7]), width: 600, height: 300 } });
    const chip = host.querySelector('[data-point-chip="5"]')!;
    expect(chip.textContent).toContain("An area");
    expect(chip.textContent).not.toContain("Save");
    expect(chip.textContent).not.toContain("Whole screen");
    await act(async () => { chip.querySelector<HTMLButtonElement>("[data-point-thumb]")!.click(); });
    const preview = host.querySelector("[data-point-preview]")!;
    expect(preview.querySelector("svg")!.getAttribute("viewBox")).toBe("0 0 300 150");
    expect(preview.querySelectorAll("[aria-pressed]")).toHaveLength(0);
    await act(async () => { preview.querySelector<HTMLButtonElement>("button")!.click(); });
    await type("what is in here?");
    await send();
    expect([...(posts("/api/attachments")[0]!.init!.body as Uint8Array)]).toEqual([7, 7, 7]);
    const body = JSON.parse(String(posts("/messages")[0]!.init!.body)) as { pointed: Array<Record<string, unknown>> };
    expect(body.pointed[0]).toMatchObject({ what: "area", area, pictureRect: area });
  });

  it("drops words heard after their capture was taken off", async () => {
    await settle();
    await capture(1);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-chip] button")!.click(); });
    await say({ kind: "words", value: { id: 1, said: { text: "too late" } } });
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("");
  });

  it("dictates into the field with its mic: the words follow what was typed, and stop with the mic", async () => {
    await settle();
    await capture(1);
    await type("look at");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-mic]")!.click(); });
    expect(dictate).toHaveBeenLastCalledWith(true);
    await say({ kind: "dictation", value: { text: "the second row", partial: true } });
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("look at the second row");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-mic]")!.click(); });
    expect(dictate).toHaveBeenLastCalledWith(false);
    await say({ kind: "dictation", value: { text: "the second row, please", partial: false } });
    await say({ kind: "dictation-end", value: { code: 0, reason: "completed" } });
    expect(host.querySelector<HTMLTextAreaElement>("[data-point-field]")!.value).toBe("look at the second row, please");
    expect(host.querySelector("[data-point-mic]")!.getAttribute("aria-pressed")).toBe("false");
  });

  it("stops its mic when the input closes, and shows how far the first voice download is", async () => {
    await settle();
    await capture(1);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-mic]")!.click(); });
    expect(dictate).toHaveBeenLastCalledWith(true);
    await say({ kind: "voice-ready", value: { percent: 34, megabytes: 147 } });
    expect(host.querySelector("[data-point-voice-ready]")?.textContent).toContain("Downloading voice model (147 MB)… 34%");
    await say({ kind: "reset", value: undefined });
    expect(dictate).toHaveBeenLastCalledWith(false);
    await say({ kind: "voice-ready", value: { percent: null } });
    expect(host.querySelector("[data-point-voice-ready]")).toBeNull();
  });

  it("says in one line when this server has no bot to ask", async () => {
    calls.answer = (path) => (path.startsWith("/api/bots?") ? Promise.resolve({ bots: [] }) : Promise.resolve({}));
    await settle();
    await say({ kind: "reset", value: undefined });
    await capture(1);
    expect(host.querySelector("[data-point-no-bot]")?.textContent).toBe("There is no bot here to ask yet.");
  });
});

describe("a recording in the Show and tell input", () => {
  it("shows as one chip, opens to its steps, and sends with no words: its frames attached and the timeline naming only those", async () => {
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:x");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    calls.answer = (path) => {
      if (path.startsWith("/api/bots?")) return Promise.resolve(BOTS);
      if (path.endsWith("/tasks")) return Promise.resolve({ task: { threadId: "t-rec" } });
      if (path.startsWith("/api/attachments")) return Promise.resolve({ path: "/uploads/frame.jpg", mime: "image/jpeg", bytes: 1 });
      return Promise.resolve({});
    };
    await settle();
    await say({ kind: "recording", value: {
      id: 4, app: "Mail", video: new Uint8Array([1]),
      frames: [{ name: "recording-4-a-1.jpg", bytes: new Uint8Array([1]) }, { name: "recording-4-a-2.jpg", bytes: new Uint8Array([2]) }],
      pick: { kind: "demonstration", duration: 5_000, display: { width: 1440, height: 900 }, steps: [
        { kind: "click", at: 100, text: "Inbox", picture: "recording-4-a-1.jpg" },
        { kind: "type", at: 900, text: "hello" },
        { kind: "point", at: 2_000, text: "Archive", picture: "recording-4-a-2.jpg" },
      ] },
    } });
    expect(host.querySelector("[data-point-recording]")?.textContent).toContain("Recording 0:05");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-point-recording] button[aria-expanded]")!.click(); });
    expect(host.querySelectorAll("[data-recording-step]")).toHaveLength(3);
    expect(host.querySelector("video")?.getAttribute("src")).toBe("blob:x");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-recording-step="point"] button')!.click(); });
    expect(host.querySelectorAll("[data-recording-step]")).toHaveLength(2);
    await send();
    expect(posts("/api/attachments")).toHaveLength(1);
    const message = JSON.parse(String(posts("/messages")[0]!.init!.body));
    expect(message.pointed).toEqual([{ kind: "demonstration", duration: 5_000, display: { width: 1440, height: 900 }, steps: [
      { kind: "click", at: 100, text: "Inbox", picture: "recording-4-a-1.jpg" },
      { kind: "type", at: 900, text: "hello" },
    ] }]);
    expect(message.text).toContain('name="recording-4-a-1.jpg"');
    expect(host.querySelector("[data-point-recording]")).toBeNull();
  });
});

describe("Show and tell capture destination choice", () => {
  it("lets the user switch between main chat, one reused conversation, and a new conversation locally", async () => {
    let created = 0;
    const bots = { bots: [{ id: "scout", name: "Scout", mainThreadId: "main-1", tasks: [{ threadId: "main-1" }, { threadId: "quiet-1", quiet: true }] }] };
    calls.answer = (path) => {
      if (path.startsWith("/api/bots?")) return Promise.resolve(bots);
      if (path.endsWith("/tasks")) return Promise.resolve({ task: { threadId: `new-${++created}` } });
      return Promise.resolve({});
    };
    await settle();
    await say({ kind: "reset", value: undefined });
    await capture(1);
    await type("reused first");
    await send();
    expect(JSON.parse(String(posts("/messages")[0]!.init!.body)).threadId).toBe("quiet-1");
    expect(posts("/tasks")).toHaveLength(0);

    await say({ kind: "reset", value: undefined });
    await capture(2);
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-expanded][title]")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-point-destination="main"]')!.click(); });
    await type("to main");
    await send();
    expect(JSON.parse(String(posts("/messages")[1]!.init!.body)).threadId).toBe("main-1");
    expect(posts("/tasks")).toHaveLength(0);

    await say({ kind: "reset", value: undefined });
    await capture(3);
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-expanded][title]")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-point-destination="new"]')!.click(); });
    await type("fresh one");
    await send();
    expect(JSON.parse(String(posts("/messages")[2]!.init!.body)).threadId).toBe("new-1");
    expect(posts("/tasks")).toHaveLength(1);
  });

  it("reuses the bot's quiet conversation by default on self-hosted servers and supports main and new", async () => {
    await act(async () => { root.unmount(); });
    let created = 0;
    const paired = {
      scope: "c".repeat(64),
      list: vi.fn(async () => [{
        id: "scout", name: "Scout", mainThreadId: "remote-main",
        tasks: [{ threadId: "remote-main" }, { threadId: "remote-quiet", quiet: true }],
      }]),
      create: vi.fn(async () => `remote-new-${++created}`),
      send: vi.fn(async () => true),
      cancel: vi.fn(),
    };
    const remoteBridge: PointCardBridge = {
      paired,
      listen: (callback) => { hear = callback; return () => { hear = null; }; },
      close: vi.fn(), size: vi.fn(), mode: vi.fn(), drag: vi.fn(), look: vi.fn(), allowScreen: vi.fn(), openInApp: vi.fn(), dictate: vi.fn(),
    };
    root = createRoot(host);
    await act(async () => { root.render(createElement(PointPopup, { bridge: remoteBridge })); });

    await say({ kind: "visible", value: undefined });
    await capture(10);
    await type("remote reused");
    await send();
    expect(paired.create).not.toHaveBeenCalled();
    expect(paired.send).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "scout", threadId: "remote-quiet" }));

    await say({ kind: "reset", value: undefined });
    await say({ kind: "visible", value: undefined });
    await capture(11);
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-expanded][title]")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-point-destination="main"]')!.click(); });
    await type("remote main");
    await send();
    expect(paired.create).not.toHaveBeenCalled();
    expect(paired.send).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "scout", threadId: "remote-main" }));

    await say({ kind: "reset", value: undefined });
    await say({ kind: "visible", value: undefined });
    await capture(12);
    await act(async () => { host.querySelector<HTMLButtonElement>("button[aria-expanded][title]")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-point-destination="new"]')!.click(); });
    await type("remote new");
    await send();
    expect(paired.create).toHaveBeenCalledTimes(1);
    expect(paired.send).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "scout", threadId: "remote-new-1" }));
  });
});
