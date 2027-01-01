// @vitest-environment happy-dom
import { PERSON_STOPPED_TURN_NAME } from "../../../shared/client-cancel";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppState, Bot, Message, Task } from "@/state/store";
import { setAdvancedMode } from "@/lib/interface-mode";

const draft = vi.hoisted(() => vi.fn());
vi.mock("@/lib/drafts", async (original) => ({ ...await original<typeof import("@/lib/drafts")>(), startComposerDraft: draft }));
vi.mock("@/lib/cloud-guest", async (original) => ({ ...await original<typeof import("@/lib/cloud-guest")>(), useCanWriteIn: (_id: string, level?: string) => level !== "view", useReactor: () => "user" }));

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  wide: true,
  api: vi.fn(),
  admin: true as boolean | null,
  newChat: null as AppState["newChat"],
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: unknown[]) => fixture.api(...args),
    useStore: () => ({ state: { ...original.initialState, newChat: fixture.newChat }, dispatch: fixture.dispatch }),
  };
});
vi.mock("@/lib/use-media-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/use-media-query")>(),
  useMediaQuery: () => fixture.wide,
}));

const { BotConversations, CONVERSATIONS_SHOWN, ThreadsPage, forgetConversationLines } = await import("./Conversations");

const now = Date.now();
const task = (threadId: string, title: string, order: number, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: now - 86_400_000, updatedAt: now - order * 60_000, lastThreadOrderAt: now - order * 60_000, ...extra });
const tasks: Task[] = [
  task("launch", "Translate the launch post", 1, { unread: true }),
  task("who", "Who am I?", 2),
  task("pricing", "Competitor pricing", 3, { busy: true, activity: "working", turnStartedAt: now - 72_000 }),
  task("deck", "Summarise the board deck", 4),
  task("podcasts", "Find three podcasts about agents", 5),
  task("hiring", "Draft the hiring post", 6, { pinned: true }),
  task("compare", "Compare two note apps", 7),
  task("trip", "Plan the Lisbon trip", 8),
  task("taxes", "Sort the tax receipts", 9),
  task("gift", "Birthday gift ideas", 10),
  task("run", "Morning brief run", 0, { routineRunId: "run-1" }),
];
const reply = (threadId: string, text: string): Message => ({ id: `${threadId}-reply`, role: "bot", kind: "text", text, at: now });
const lines: Record<string, string> = {
  launch: "Done. Want me to translate another post?",
  pricing: "Pricing compared, table attached",
  deck: "Five key points and two risks",
  podcasts: "Three shows with episode links",
  hiring: "Draft ready for review",
  compare: "One extracts, the other decides",
};
const research = (extra: Partial<Bot> = {}): Bot => ({
  id: "research", threadId: "who", name: "Research", title: "", description: "", notifications: true, color: "green",
  unread: true, modelSelection: { instanceId: "fake", model: "fake" }, tasks, messages: [reply("who", "You're the owner of this install")],
  ...extra,
});

let host: HTMLDivElement;
let root: Root;
const render = (bot: Bot, onOpen: (page: string) => void = () => {}) => flushSync(() => root.render(createElement(BotConversations, { bot, onOpen })));
const page = (bot: Bot) => flushSync(() => root.render(createElement(ThreadsPage, { bot })));
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const listed = () => [...host.querySelectorAll("[data-conversation]")].map((row) => row.getAttribute("data-conversation"));
const row = (threadId: string) => host.querySelector(`[data-conversation="${threadId}"]`)!;
const click = (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
};
const toggleOf = (group: string) => host.querySelector(`[data-thread-group-toggle="${group}"]`)!;
const type = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
};

beforeEach(() => {
  draft.mockReset();
  fixture.dispatch.mockReset();
  fixture.wide = true;
  fixture.newChat = null;
  fixture.api.mockReset();
  forgetConversationLines();
  fixture.api.mockImplementation((path: string) => {
    const threadId = decodeURIComponent(path.split("/")[3]!);
    return Promise.resolve({ messages: lines[threadId] ? [reply(threadId, lines[threadId])] : [], activeLeafId: null });
  });
  document.documentElement.dataset.reducedMotion = "true";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("a bot's conversations in its panel", () => {
  it("offers the public web conversation link alongside the app link in Advanced mode, and copies its exact address", async () => {
    setAdvancedMode(true);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/settings/custom-domain"
      ? Promise.resolve({ publicUrl: "https://chat.example/" }) : previous(path));
    try {
      page(research());
      click(host.querySelector('[aria-label="Actions for Translate the launch post"]'));
      await vi.waitFor(() => expect(document.querySelector("[data-thread-overlay]")?.textContent).toContain("Copy link (HTTPS)"));
      const buttons = [...document.querySelector("[data-thread-overlay]")!.querySelectorAll("button")];
      expect(buttons.some((button) => button.textContent === "Copy link")).toBe(true);
      click(buttons.find((button) => button.textContent === "Copy link (HTTPS)")!);
      expect(writeText).toHaveBeenCalledWith("https://chat.example/?thread=launch&bot=research");
    } finally { vi.unstubAllGlobals(); setAdvancedMode(false); }
  });

  it("names this server's public address in the app link, so a phone opens it on the right saved server", async () => {
    setAdvancedMode(true);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/settings/custom-domain"
      ? Promise.resolve({ publicUrl: "https://chat.example:8443/" }) : previous(path));
    try {
      page(research());
      click(host.querySelector('[aria-label="Actions for Translate the launch post"]'));
      await vi.waitFor(() => expect(document.querySelector("[data-thread-overlay]")?.textContent).toContain("Copy link (HTTPS)"));
      click([...document.querySelector("[data-thread-overlay]")!.querySelectorAll("button")].find((button) => button.textContent === "Copy link")!);
      expect(writeText).toHaveBeenCalledWith("openmausbot://thread/launch?bot=research&server=chat.example%3A8443");
    } finally { vi.unstubAllGlobals(); setAdvancedMode(false); }
  });

  it("keeps the app link available in Advanced mode when the public-address request fails", async () => {
    setAdvancedMode(true);
    const previous = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation((path: string) => path === "/api/settings/custom-domain"
      ? Promise.reject(new Error("not permitted")) : previous(path));
    page(research());
    click(host.querySelector('[aria-label="Actions for Translate the launch post"]'));
    await Promise.resolve();
    const menu = document.querySelector("[data-thread-overlay]")!;
    expect([...menu.querySelectorAll("button")].some((button) => button.textContent === "Copy link")).toBe(true);
    expect(menu.textContent).not.toContain("Copy link (HTTPS)");
    setAdvancedMode(false);
  });

  it("lists three, newest first, with the open one marked, and Show more opens the Threads page", () => {
    const opened: string[] = [];
    render(research(), (page) => opened.push(page));
    expect(CONVERSATIONS_SHOWN).toBe(3);
    expect(listed()).toEqual(["hiring", "launch", "who"]);
    expect(row("who").getAttribute("aria-current")).toBe("true");
    expect(row("launch").getAttribute("aria-current")).toBeNull();
    expect(row("who").className).toContain("bg-ink/[0.06]");
    expect(row("launch").className).not.toContain("bg-ink/[0.06]");
    expect(listed()).not.toContain("run");
    expect(host.querySelector('[data-panel-card="conversations"] [data-card-label]')!.textContent).toBe("Threads");
    const more = host.querySelector('[data-panel-page="threads"]')!;
    expect(more.textContent).toBe("Show more");
    click(more);
    expect(opened).toEqual(["threads"]);
  });

  it("draws each row as a thread icon, its title, and Working, Waiting or when it last changed, as the Threads page does", () => {
    render(research({ threadId: "pricing", messages: [] }));
    expect(listed()).toEqual(["hiring", "launch", "pricing"]);
    expect(row("pricing").textContent).toBe("Competitor pricingWorking");
    expect(row("pricing").querySelector("[data-thread-working]")!.className).toContain("text-success");
    expect(row("pricing").querySelector("time")).toBeNull();
    expect(row("launch").querySelector("[data-thread-working]")).toBeNull();
    render(research({ threadId: "pricing", messages: [], tasks: tasks.map((task) => task.threadId === "launch" ? { ...task, busy: true, activity: "waiting-on-you" as const } : task) }));
    expect(row("launch").querySelector("[data-thread-status]")!.textContent).toBe("Waiting");
    expect(row("launch").querySelector("[data-thread-status]")!.className).toContain("text-warning");
    expect(row("launch").querySelector("[data-thread-working]")).toBeNull();
    expect(row("launch").querySelector("svg")).not.toBeNull();
    expect(row("hiring").querySelector("time")!.className).toContain("text-ink-tertiary");
  });

  it("keeps the open conversation listed in the third place when it is older than the first three", () => {
    render(research({ threadId: "gift", messages: [] }));
    expect(listed()).toEqual(["hiring", "launch", "gift"]);
  });

  it("lists the main thread first, above a pinned one, however old it is", () => {
    render(research({ mainThreadId: "gift" }));
    expect(listed()).toEqual(["gift", "hiring", "who"]);
    render(research({ mainThreadId: "hiring" }));
    expect(listed().slice(0, 2)).toEqual(["hiring", "launch"]);
  });

  it("fetches no last lines for the card", async () => {
    render(research());
    await settle();
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("lists the only thread with Show more into the Threads page, and search opens the page on its field", () => {
    const opened: string[] = [];
    render(research({ tasks: [task("who", "Who am I?", 2)] }), (page) => opened.push(page));
    expect(host.querySelector("[data-conversations-new]")).not.toBeNull();
    expect(listed()).toEqual(["who"]);
    click(host.querySelector('[data-panel-page="threads"]'));
    expect(opened).toEqual(["threads"]);
    opened.length = 0;
    click(host.querySelector("[data-conversations-search]"));
    expect(opened).toEqual(["threads"]);
    page(research({ tasks: [task("who", "Who am I?", 2)] }));
    expect(document.activeElement).toBe(host.querySelector("[data-conversations-query]"));
    expect(listed()).toEqual(["who"]);
  });

  it("focuses the page's search only when the card's search asked for it", () => {
    page(research());
    expect(host.querySelector("[data-conversations-query]")).not.toBeNull();
    expect(document.activeElement).not.toBe(host.querySelector("[data-conversations-query]"));
  });

  it("puts search, then a New thread icon button, on the section's label line, above the rows", () => {
    render(research());
    expect(host.querySelector('[data-panel-card="conversations"]')!.getAttribute("aria-label")).toBe("Threads");
    const search = host.querySelector("[data-conversations-search]")!;
    expect(search.getAttribute("aria-label")).toBe("Search threads");
    const add = host.querySelector("[data-conversations-new]")!;
    expect([add.getAttribute("aria-label"), add.getAttribute("title"), add.textContent]).toEqual(["New thread", "New thread", ""]);
    expect(add.closest("[data-card-label]")).toBe(search.closest("[data-card-label]"));
    expect(search.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(add.compareDocumentPosition(host.querySelector("[data-conversation]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("marks an unread reply with a dot and a pinned conversation with a pin before its time, a running one with how long it has worked, and one waiting on the person", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    page(research());
    await settle();
    expect(row("launch").querySelector('[aria-label="Unread"]')).not.toBeNull();
    expect(row("who").querySelector('[aria-label="Unread"]')).toBeNull();
    expect(row("hiring").querySelector('svg[aria-label="Pin"]')).not.toBeNull();
    expect(row("launch").querySelector('svg[aria-label="Pin"]')).toBeNull();
    for (const [id, marker] of [["launch", '[aria-label="Unread"]'], ["hiring", 'svg[aria-label="Pin"]']] as const) {
      const markers = row(id).querySelector("[data-thread-markers]")!;
      expect(markers.querySelector(marker)).not.toBeNull();
      expect(markers.nextElementSibling!.hasAttribute("data-thread-status")).toBe(true);
    }
    expect(row("who").querySelector("[data-thread-markers]")!.childElementCount).toBe(0);
    expect(host.querySelector('[data-thread-group="working"] [data-conversation="pricing"] [data-thread-status]')!.textContent).toBe("Working 1m 12s");
    expect([...host.querySelectorAll("[data-thread-status]")].filter((status) => status.textContent!.startsWith("Working"))).toHaveLength(1);
    expect(row("launch").querySelector("[data-thread-status] time")).not.toBeNull();
    page(research({ tasks: tasks.map((task) => task.threadId === "launch" ? { ...task, activity: "waiting-on-you" as const } : task) }));
    expect(row("launch").querySelector("[data-thread-status]")!.textContent).toBe("Waiting");
    expect(row("launch").textContent!.match(/Waiting/g)).toHaveLength(1);
  });

  it("marks the bot's main thread on the page with the same star as the sidebar's thread list, and no other row", () => {
    page(research({ mainThreadId: "launch" }));
    const star = row("launch").querySelector('[role="img"][aria-label="Main thread"]');
    expect(star?.getAttribute("title")).toBe("Main thread");
    expect(star?.querySelector("svg")).not.toBeNull();
    expect(star?.textContent).toBe("Main");
    expect(row("who").querySelector('[aria-label="Main thread"]')).toBeNull();
    page(research({ mainThreadId: "who" }));
    expect(row("who").querySelector('[aria-label="Main thread"]')).not.toBeNull();
    expect(row("launch").querySelector('[aria-label="Main thread"]')).toBeNull();
    page(research());
    expect(host.querySelector('[aria-label="Main thread"]')).toBeNull();
  });

  it("shows the machine each thread runs on in place of its last line on the page, fetching the last lines of the ones that are not open", async () => {
    page(research({ tasks: tasks.filter((task) => ["who", "launch", "hiring"].includes(task.threadId)) }));
    await settle();
    const places = ["who", "launch", "hiring"].map((id) => row(id).querySelector("[data-thread-place]"));
    expect(places.every((place) => place?.querySelector("svg") && place.textContent)).toBe(true);
    expect(new Set(places.map((place) => place!.textContent)).size).toBe(1);
    expect(row("who").textContent).not.toContain("You're the owner of this install");
    expect(row("launch").textContent).not.toContain("Done. Want me to translate another post?");
    expect(fixture.api.mock.calls.map(([path]) => path).sort()).toEqual([
      "/api/threads/hiring/messages?limit=8",
      "/api/threads/launch/messages?limit=8",
    ]);
    expect(fixture.api.mock.calls[0]![1]).toEqual({ background: true });
  });

  it("leaves the place out when the threads run on this computer, keeping the second line only for who closed one", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    Object.assign(window, { ogb: { companion: {} } });
    try {
      page(research({ tasks: tasks.map((task) => task.threadId === "deck" ? { ...task, closedBy: lead } : task) }));
      click(toggleOf("ended"));
      expect(host.querySelector("[data-thread-place]")).toBeNull();
      expect(row("who").querySelector("[data-thread-meta]")).toBeNull();
      expect(row("deck").querySelector("[data-thread-meta]")!.textContent).toBe("closed by Lead");
    } finally {
      delete (window as { ogb?: unknown }).ogb;
    }
  });

  it("puts who closed a thread on its second line, beside the place, and drops Archived under the Archived heading", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    page(research({ tasks: tasks.map((task) => task.threadId === "deck" ? { ...task, closedBy: lead } : task.threadId === "gift" ? { ...task, archivedAt: now - 1000 } : task) }));
    click(toggleOf("ended"));
    click(toggleOf("archived"));
    const deck = row("deck");
    expect(deck.querySelector("[data-sidebar-thread-row] > span > span")!.textContent).not.toContain("closed by");
    expect(deck.querySelector("[data-thread-meta] [data-thread-place]")).not.toBeNull();
    expect(deck.querySelector("[data-thread-byline]")!.textContent).toBe("closed by Lead");
    expect(row("gift").querySelector("[data-thread-byline]")).toBeNull();
    expect(row("gift").textContent).not.toContain("Archived");
    const input = host.querySelector<HTMLInputElement>("[data-conversations-query]")!;
    type(input, "gift");
    expect(row("gift").querySelector("[data-sidebar-thread-row] > span > span")!.textContent).toContain("Birthday gift ideas");
    expect(row("gift").textContent).not.toContain("Archived");
  });

  it("groups the page into Working, Settled, Ended and Archived, folding the last two", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    page(research({ tasks: tasks.map((task) => task.threadId === "deck" ? { ...task, closedBy: lead } : task.threadId === "gift" ? { ...task, archivedAt: now - 1000 } : task) }));
    expect([...host.querySelectorAll<HTMLElement>("[data-thread-group]")].map((group) => group.dataset.threadGroup)).toEqual(["working", "settled", "ended", "archived"]);
    expect(["working", "settled", "ended", "archived"].map((id) => [toggleOf(id).textContent, toggleOf(id).getAttribute("aria-expanded")])).toEqual([
      ["Working1", "true"], ["Settled7", "true"], ["Ended1", "false"], ["Archived1", "false"],
    ]);
    expect(listed()).toEqual(["pricing", "hiring", "launch", "who", "podcasts", "compare", "trip", "taxes"]);
    click(toggleOf("settled"));
    expect(listed()).toEqual(["pricing"]);
  });

  it("leaves out a group with nothing in it", () => {
    page(research({ tasks: tasks.filter((task) => task.threadId !== "pricing") }));
    expect([...host.querySelectorAll<HTMLElement>("[data-thread-group]")].map((group) => group.dataset.threadGroup)).toEqual(["settled"]);
  });

  it("searches titles and last lines on the page, opening every group, and says when nothing matches", async () => {
    page(research());
    const input = host.querySelector<HTMLInputElement>("[data-conversations-query]")!;
    expect(input.getAttribute("placeholder")).toBe("Search Research's threads");
    type(input, "post");
    expect(listed()).toEqual(["hiring", "launch"]);
    await settle();
    type(input, "episode");
    await settle();
    expect(listed()).toEqual(["podcasts"]);
    type(input, "zebra");
    expect(listed()).toEqual([]);
    expect(host.textContent).toContain("Nothing matches “zebra”");

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    flushSync(() => input.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(input.value).toBe("");
    expect(listed()).toHaveLength(10);
  });

  it("opens a conversation, and leaves the open one alone", () => {
    render(research());
    click(row("launch"));
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "switchTask", botId: "research", threadId: "launch" }]]);
    fixture.dispatch.mockReset();
    click(row("who"));
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("renames a card row from its context menu or double-click, and skips view-only bots", () => {
    render(research());
    const ctx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 90 });
    flushSync(() => { row("launch").dispatchEvent(ctx); });
    expect(ctx.defaultPrevented).toBe(true);
    const rename = document.querySelector<HTMLButtonElement>('[data-thread-context-menu] [role="menuitem"]')!;
    expect(rename.textContent).toBe("Rename");
    click(rename);
    let input = host.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
    type(input, "Launch announcement");
    flushSync(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "research", threadId: "launch", title: "Launch announcement" });

    fixture.dispatch.mockReset();
    flushSync(() => { row("launch").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    input = host.querySelector<HTMLInputElement>('input[aria-label="Rename thread"]')!;
    type(input, "Launch recap");
    flushSync(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "renameTask", botId: "research", threadId: "launch", title: "Launch recap" });

    fixture.dispatch.mockReset();
    render(research({ yourAccess: "view" }));
    const viewCtx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    flushSync(() => { row("launch").dispatchEvent(viewCtx); });
    expect(viewCtx.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-thread-context-menu]")).toBeNull();
  });

  it("opens a conversation from the Threads page", () => {
    page(research());
    click(row("pricing").querySelector('[data-sidebar-thread-row="pricing"]'));
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "switchTask", botId: "research", threadId: "pricing" }]]);
  });

  it("keeps the phone panel open through both clicks of a rename gesture", () => {
    vi.useFakeTimers();
    try {
      fixture.wide = false;
      render(research());
      const target = row("launch");
      for (const [type, detail] of [["click", 1], ["click", 2], ["dblclick", 2]] as const) {
        flushSync(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, detail })); });
        expect(fixture.dispatch).not.toHaveBeenCalled();
      }
      flushSync(() => vi.advanceTimersByTime(400));
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(host.querySelector('input[aria-label="Rename thread"]')).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("still opens a conversation on a single phone click", () => {
    vi.useFakeTimers();
    try {
      fixture.wide = false;
      render(research());
      flushSync(() => { row("launch").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
      flushSync(() => vi.advanceTimersByTime(400));
      expect(fixture.dispatch.mock.calls).toEqual([
        [{ type: "switchTask", botId: "research", threadId: "launch" }],
        [{ type: "toggleSettings", open: false }],
      ]);
    } finally { vi.useRealTimers(); }
  });

  it("closes the panel after opening or starting a conversation at phone width", () => {
    fixture.wide = false;
    render(research());
    flushSync(() => { row("launch").dispatchEvent(new PointerEvent("click", { pointerType: "touch", detail: 1, bubbles: true })); });
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "switchTask", botId: "research", threadId: "launch" }],
      [{ type: "toggleSettings", open: false }],
    ]);
    fixture.dispatch.mockReset();
    click(host.querySelector("[data-conversations-new]"));
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "newTask", botId: "research" }], [{ type: "toggleSettings", open: false }]]);
  });

  it("starts a new thread from its button, keeping the panel open on a wide window", () => {
    render(research());
    const add = host.querySelector("[data-conversations-new]")!;
    expect(add.getAttribute("aria-keyshortcuts")).toBe("Meta+T Control+T");
    click(add);
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "newTask", botId: "research" }]]);
  });

  it("pins, archives, renames and deletes on the page through the thread menu the sidebar uses", () => {
    page(research());
    const menuFor = (title: string) => {
      click(host.querySelector(`[aria-label="Actions for ${title}"]`));
      return [...document.querySelector(`[data-thread-overlay][aria-label="Actions for ${title}"]`)!.querySelectorAll("button")];
    };
    const items = menuFor("Translate the launch post");
    expect(items.map((button) => button.textContent)).toEqual(["Open beside chat", "Rename thread", "Memory", "Pin", "Set as main thread", "Archive", "Delete thread"]);
    click(items.find((button) => button.textContent === "Pin")!);
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "updateTask", botId: "research", threadId: "launch", patch: { pinned: true } }]]);
    fixture.dispatch.mockReset();
    click(menuFor("Translate the launch post").find((button) => button.textContent === "Archive")!);
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "updateTask", botId: "research", threadId: "launch", patch: { archivedAt: expect.any(Number) } }]]);
  });

  it("keeps Open beside chat on the previous conversation while a blank chat is open", () => {
    const itemsFor = (title: string) => {
      click(host.querySelector(`[aria-label="Actions for ${title}"]`));
      const buttons = [...document.querySelector(`[data-thread-overlay][aria-label="Actions for ${title}"]`)!.querySelectorAll("button")].map((button) => button.textContent);
      click(host.querySelector(`[aria-label="Actions for ${title}"]`));
      return buttons;
    };
    page(research());
    expect(itemsFor("Who am I?")).not.toContain("Open beside chat");
    page(research({ switchingTo: "launch" }));
    expect(itemsFor("Translate the launch post")).not.toContain("Open beside chat");
    fixture.newChat = { session: 1, botId: "research", held: [] };
    page(research());
    expect(itemsFor("Who am I?")).toContain("Open beside chat");
  });

  it("omits Open beside chat below 768px so keyboard focus lands on the first visible item and Escape closes the menu", () => {
    fixture.wide = false;
    page(research());
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Actions for Translate the launch post"]')!;
    click(trigger);
    const menu = document.querySelector('[data-thread-overlay][aria-label="Actions for Translate the launch post"]')!;
    const items = [...menu.querySelectorAll("button")];
    expect(items.map((button) => button.textContent)).not.toContain("Open beside chat");
    expect(document.activeElement).toBe(items[0]);
    expect(items[0]?.textContent).toBe("Rename thread");
    flushSync(() => { items[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.querySelector("[data-thread-overlay]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("sets the row's own thread as the main one from its menu, and not the one that already is, an archived one, or for a member", () => {
    const toggle = (title: string) => click(host.querySelector(`[aria-label="Actions for ${title}"]`));
    const item = (title: string) => [...document.querySelector(`[data-thread-overlay][aria-label="Actions for ${title}"]`)!.querySelectorAll("button")]
      .find((button) => button.textContent === "Set as main thread");
    const archived = [...tasks, task("old", "Old notes", 11, { archivedAt: now })];
    page(research({ mainThreadId: "launch", threadId: "old", tasks: archived }));
    toggle("Who am I?");
    click(item("Who am I?")!);
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "updateBot", botId: "research", patch: { mainThreadChoice: "who" } }]]);
    toggle("Translate the launch post");
    const already = item("Translate the launch post")!;
    expect([already.disabled, already.title]).toEqual([true, "This is already the main thread"]);
    toggle("Translate the launch post");
    toggle("Old notes");
    expect(item("Old notes")).toBeUndefined();
    toggle("Old notes");
    fixture.admin = false;
    page(research({ mainThreadId: "launch", threadId: "deck" }));
    toggle("Who am I?");
    expect(item("Who am I?")).toBeUndefined();
    fixture.admin = true;
  });

  it("keeps a search on the page when its match is archived, finding it under Archived", () => {
    const two = [task("who", "Who am I?", 2), task("deck", "Summarise the board deck", 4)];
    page(research({ tasks: two }));
    type(host.querySelector<HTMLInputElement>("[data-conversations-query]")!, "deck");
    page(research({ tasks: [two[0]!, { ...two[1]!, archivedAt: now - 1000 }] }));
    expect(host.querySelector<HTMLInputElement>("[data-conversations-query]")!.value).toBe("deck");
    expect(host.querySelector('[data-thread-group="archived"] [data-conversation="deck"]')).not.toBeNull();
  });

  it("keeps the open conversation listed when it is archived and the only one left", () => {
    const two = [task("who", "Who am I?", 2, { archivedAt: now - 1000 }), task("deck", "Summarise the board deck", 4, { archivedAt: now - 2000 })];
    render(research({ tasks: two }));
    expect(listed()).toEqual(["who"]);
    expect(host.querySelector('[data-panel-page="threads"]')!.textContent).toBe("Show more");
    page(research({ tasks: two }));
    expect(listed()).toEqual(["who"]);
    expect(toggleOf("archived").textContent).toBe("Archived1");
  });

  it("lists archived threads under Archived on the page, where they can be unarchived", () => {
    render(research({ tasks: tasks.map((task) => task.threadId === "launch" || task.threadId === "deck" ? { ...task, archivedAt: now - 1000 } : task) }));
    expect(listed()).toEqual(["hiring", "who", "pricing"]);
    page(research({ tasks: tasks.map((task) => task.threadId === "launch" || task.threadId === "deck" ? { ...task, archivedAt: now - 1000 } : task) }));
    const active = ["pricing", "hiring", "who", "podcasts", "compare", "trip", "taxes", "gift"];
    expect(listed()).toEqual(active);
    expect(toggleOf("archived").getAttribute("aria-expanded")).toBe("false");
    click(toggleOf("archived"));
    expect(listed()).toEqual([...active, "launch", "deck"]);
    click(host.querySelector('[aria-label="Actions for Summarise the board deck"]'));
    const unarchive = [...document.querySelector('[data-thread-overlay][aria-label="Actions for Summarise the board deck"]')!.querySelectorAll("button")]
      .find((button) => button.textContent === "Unarchive")!;
    click(unarchive);
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "updateTask", botId: "research", threadId: "deck", patch: { archivedAt: null } }]]);
  });

  it("moves ended threads out of the card into Ended on the page, folded until opened", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    const endedTasks = tasks.map((task) => task.threadId === "launch" || task.threadId === "pricing" ? { ...task, busy: false, activity: undefined, closedBy: lead } : task);
    render(research({ tasks: endedTasks }));
    expect(listed()).toEqual(["hiring", "who", "deck"]);
    page(research({ tasks: endedTasks }));
    const active = ["hiring", "who", "deck", "podcasts", "compare", "trip", "taxes", "gift"];
    expect(listed()).toEqual(active);
    const toggle = toggleOf("ended");
    expect(toggle.textContent).toBe("Ended2");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(listed()).toEqual([...active, "launch", "pricing"]);
    click(toggle);
    expect(listed()).toEqual(active);
  });

  it("keeps an ended conversation in the list while it is open or the main one, and finds ended ones in search", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    const endedTasks = tasks.map((task) => ["who", "gift", "deck"].includes(task.threadId) ? { ...task, closedBy: lead } : task);
    render(research({ mainThreadId: "gift", tasks: endedTasks }));
    expect(listed()).toEqual(["gift", "hiring", "who"]);
    page(research({ mainThreadId: "gift", tasks: endedTasks }));
    expect(listed()).toContain("who");
    expect(listed()).not.toContain("deck");
    expect(toggleOf("ended").textContent).toBe("Ended1");
    type(host.querySelector<HTMLInputElement>("[data-conversations-query]")!, "board");
    expect(listed()).toEqual(["deck"]);
  });

  it("lists the card when the only other conversation has ended, and finds it on the page", () => {
    const lead = { botId: "lead", name: "Lead", at: now };
    const two = [task("who", "Who am I?", 2), task("deck", "Summarise the board deck", 4, { closedBy: lead })];
    render(research({ tasks: two }));
    expect(listed()).toEqual(["who"]);
    page(research({ tasks: two }));
    expect(toggleOf("ended").textContent).toBe("Ended1");
    type(host.querySelector<HTMLInputElement>("[data-conversations-query]")!, "board");
    expect(listed()).toEqual(["deck"]);
  });
});

describe("unfinished jobs", () => {
  it("lists a stopped conversation, a stalled one and one needing an answer, without restarting any of them", () => {
    const stopped: Message = { id: "stop", at: now, role: "bot", kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME, ok: true }, turnId: "attempt" };
    page(research({ messages: [stopped], tasks: [
      task("who", "Review the outline", 1),
      task("slow", "Draw the plan", 2, { activity: "no-signal", busy: true }),
      task("ask", "Choose a title", 3, { activity: "waiting-on-you" }),
      task("done", "Completed work", 4),
    ] }));
    const jobs = host.querySelector('[data-panel-card="jobs"]');
    expect(jobs).not.toBeNull();
    expect(jobs!.textContent).toContain("Review the outline");
    expect(jobs!.textContent).toContain("Draw the plan");
    expect(jobs!.textContent).toContain("Choose a title");
    expect(jobs!.textContent).not.toContain("Completed work");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});

it("drafts in the stopped thread and opens it, never sending on the reader's behalf", async () => {
  fixture.api.mockResolvedValue({ messages: [{ id: "stop", at: now, role: "bot", kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME } }] });
  const bot = research({ tasks: tasks.slice(0, 2) });
  page(bot);
  await vi.waitFor(() => expect(host.querySelector('[data-panel-card="jobs"]')).not.toBeNull());
  click(host.querySelector('[data-panel-card="jobs"] div.flex button:last-child'));
  expect(draft).toHaveBeenCalledWith("bot:research:launch", "Continue where you left off.", []);
  expect(fixture.dispatch.mock.calls).toEqual([[{ type: "switchTask", botId: "research", threadId: "launch" }]]);
  page({ ...bot, switchingTo: "launch" });
  expect(host.querySelector('[data-panel-card="jobs"]')).toBeNull();
});

it("requires a kept version and a second click before redoing a failed job", () => {
  const request: Message = { id: "ask", at: now, role: "user", kind: "text", text: "Summarise" };
  const failed: Message = { id: "last", at: now, role: "bot", kind: "digest", turnId: "v", requestMessageId: "ask",
    digest: { turnId: "v", threadId: "who", botId: "research", at: now, durationMs: 100, error: "failed",
      files: { changed: ["a.txt"], deleted: [], added: [], kept: true }, tools: [], memory: [], reply: "", hookCoverage: "full" } };
  const bot = research({ messages: [request, failed] });
  page({ ...bot, yourAccess: "view" });
  const redo = () => host.querySelector('[data-testid="redo-step"]');
  expect(redo()).toBeNull();
  page(bot);
  click(redo());
  expect(fixture.dispatch).not.toHaveBeenCalled();
  click(host.querySelector('[data-testid="redo-step-confirm"]'));
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "editMessage", botId: "research", threadId: "who", messageId: "ask", text: "Summarise", redoTurnId: "v" });
  page(research({ messages: [request, { ...failed, digest: { ...failed.digest!, files: undefined } }] }));
  expect(redo()).toBeNull();
  page(research({ messages: [request, failed, { id: "new", at: now, turnId: "next", role: "bot", kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME } }] }));
  expect(redo()).toBeNull();
  page(research({ messages: [request, failed, { ...request, id: "later" }] }));
  expect(host.querySelector('[data-panel-card="jobs"]')).toBeNull();
});

 it("opens a short-list conversation beside the chat without selecting it, and offers the underlying chat while drafting", () => {
   render(research());
   const button = () => row("who").parentElement!.querySelector<HTMLButtonElement>("[data-thread-open-beside]");
   expect(button()).toBeNull();
   click(row("pricing").parentElement!.querySelector("[data-thread-open-beside]"));
   expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "openForkPanel", kind: "bot", ownerId: "research", threadId: "pricing", beside: true, focusComposer: true }]);
   fixture.newChat = { botId: "research", session: 1, held: [] };
   render(research());
   expect(button()).not.toBeNull();
   fixture.wide = false;
   render(research());
   expect(host.querySelector("[data-thread-open-beside]")).toBeNull();
 });
