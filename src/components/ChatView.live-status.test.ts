// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import type { RuntimeEvent } from "../../shared/runtime-events";
import type { ApprovalModeSelector } from "./ApprovalModeSelector";
import type { ModelPicker } from "./ModelPicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dispatch = vi.hoisted(() => vi.fn());
const stream = vi.hoisted(() => ({ connected: true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, connected: stream.connected, config: null, instances: [{ instanceId: "test", driverKind: "claudeAgent", displayName: "Test" } as InstanceInfo] },
    dispatch,
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/thread-preferences")>(),
  useShowThreads: () => true,
}));
const mode = vi.hoisted(() => ({ advanced: true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => mode.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { renderTrigger: (state: { open: boolean }) => unknown }) => props.renderTrigger({ open: false }),
}));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => null, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span"),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (_props: ComponentProps<typeof ModelPicker>) => createElement("span") }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: (_props: ComponentProps<typeof ApprovalModeSelector>) => createElement("span") }));

const { ChatView } = await import("./ChatView");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");
const { publishMissedFrames } = await import("@/lib/live-events");
const { keepLive, resetPlaceChatForTest } = await import("@/lib/place-chat");
const { useActivityFocus } = await import("@/lib/activity-focus");

const THREAD = "selected";
const started = Date.UTC(2026, 9, 23, 12, 0, 0);
const busyBot = (messages: Message[], busy = true): Bot => ({
  id: "bot", threadId: THREAD, name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? started : undefined, messages,
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: THREAD, title: "Dashboard", createdAt: 1, busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? started : undefined,
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "full" }],
});
const ask: Message = { id: "ask", role: "user", kind: "text", at: started, text: "Build me a sales dashboard" };
const intro: Message = { id: "intro", role: "bot", kind: "text", at: started + 5_000, text: "I'll build the dashboard now.", turnId: "t1" };

let seq = 0;
const engine = (event: Partial<RuntimeEvent>) => act(() => noteTurnEvent({
  eventId: `e${++seq}`, provider: "claudeAgent", threadId: THREAD, createdAt: new Date().toISOString(), turnId: "t1", ...event,
} as RuntimeEvent));

let host: HTMLDivElement;
let root: Root;
const render = (shown: Bot) => act(() => root.render(createElement(ChatView, { bot: shown })));
const mascot = () => host.querySelector(".turn-presence");
/** The line as it reads: the phrase fading out is not part of it. */
const statusLine = () => {
  const line = host.querySelector("[data-turn-status]")?.cloneNode(true) as HTMLElement | undefined;
  line?.querySelectorAll(".turn-phrase-out").forEach((node) => node.remove());
  return line?.textContent?.replace(/\s+/g, " ").trim() ?? null;
};

beforeEach(() => {
  vi.useFakeTimers({ now: started + 72_000 });
  resetTurnLive();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  mode.advanced = true;
  stream.connected = true;
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the working line's room at the end of the chat", () => {
  const last = () => host.querySelector('[role="log"]')!.lastElementChild as HTMLElement;

  it("is kept between turns, so the newest row rests where the line will push it and stays put when the turn ends", () => {
    mode.advanced = false;
    render(busyBot([ask, intro], false));
    expect(last().hasAttribute("data-turn-tail"), "idle, the line's room is held").toBe(true);
    expect([...last().classList], "the same room the line takes under the bot's bubble").toEqual(expect.arrayContaining(["h-9", "-mt-2"]));

    engine({ type: "turn.started" });
    render(busyBot([ask, intro]));
    expect(last().classList).toContain("turn-presence");
    expect(host.querySelector("[data-turn-tail]")).toBeNull();

    render(busyBot([ask, intro], false));
    act(() => void vi.advanceTimersByTime(600));
    expect(last().hasAttribute("data-turn-tail"), "and handed back when the line goes").toBe(true);
    expect([...last().classList]).toEqual(expect.arrayContaining(["h-9", "-mt-2"]));
  });

  it("is not held in an empty chat", () => {
    render(busyBot([], false));
    expect(host.querySelector("[data-turn-tail]")).toBeNull();
  });
});

describe("Simple mode's working line", () => {
  it("is the bot's 28px avatar and one quiet friendly phrase, with the timer and size kept in its tooltip", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    render(busyBot([ask]));
    expect(mascot()).not.toBeNull();
    expect(statusLine(), "the conversation's title names the work").toBe("Working on Dashboard");
    expect(mascot()!.innerHTML).toContain('width="28px"');
    const row = mascot()!.firstElementChild as HTMLElement;
    expect([...row.classList]).toEqual(expect.arrayContaining(["h-9", "ps-2", "gap-2"]));
    expect(row.title).toMatch(/^Working · /);
    expect(mascot()!.querySelector("[data-turn-status]")!.classList).toContain("text-ink-tertiary");
    expect(mascot()!.classList).not.toContain("-mt-2");

    engine({ type: "item.completed", itemType: "assistant_text", text: intro.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot()!.classList, "under the bot's own bubble it sits close, as one more part of the reply").toContain("-mt-2");
    // The reply that just arrived pops in first; the line comes back once it has.
    act(() => void vi.advanceTimersByTime(600));
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 14 * 1024 + 300 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Putting the page together");
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_script", file: "build.py", bytes: 300 } as Partial<RuntimeEvent>);
    expect(statusLine(), "code says the work, not the tool").toBe("Working on Dashboard");
  });

  it("keeps today's words while the title is still the opening of the ask", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    const shown = busyBot([ask]);
    render({ ...shown, tasks: shown.tasks!.map((task) => ({ ...task, title: "Build me a sales dashboard" })) });
    expect(statusLine()).toBe("Thinking it through");
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_script", file: "build.py", bytes: 300 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Writing some code");
  });

  it("rotates the work with the usual words over a long turn, and comes back to it", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    render(busyBot([ask]));
    expect(statusLine()).toBe("Working on Dashboard");
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      act(() => void vi.advanceTimersByTime(6_500));
      seen.add(statusLine()!);
    }
    expect(seen).toContain("Working on Dashboard");
    expect([...seen].some((line) => ["Thinking it through", "Mulling it over", "Working on it", "Chipping away"].includes(line))).toBe(true);
  });

  it("says Teammates working while the bot waits on its teammates", () => {
    mode.advanced = false;
    const waiting = busyBot([ask, intro], false);
    render({ ...waiting, waitingForTeammates: true, tasks: waiting.tasks!.map((task) => ({ ...task, waitingForTeammates: true })) });
    expect(statusLine()).toBe("Teammates working");
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(statusLine(), "their work is in their own chats, so this one says nothing about silence").toBe("Teammates working");
  });

  it("says how long nothing new has come once a turn goes quiet, and stops saying it when something does", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    engine({ type: "content.delta", streamKind: "assistant_text", delta: "I'll build" } as Partial<RuntimeEvent>);
    render(busyBot([ask]));
    const silence = () => host.querySelector("[data-turn-silent]")?.textContent;
    act(() => void vi.advanceTimersByTime(105_000));
    expect(silence()).toBeUndefined();
    act(() => void vi.advanceTimersByTime(15_000));
    expect(silence()).toBe("nothing new for 2 min");
    act(() => void vi.advanceTimersByTime(8 * 60_000));
    expect(silence()).toBe("nothing new for 10 min");

    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 300 } as Partial<RuntimeEvent>);
    expect(silence()).toBeUndefined();
  });

  it.each([true, false])("never counts the time before a turn started as silence (advanced: %s)", (advanced) => {
    mode.advanced = advanced;
    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(60 * 60_000));
    const sent = started + 72_000 + 60 * 60_000;
    const next: Message = { id: "next", role: "user", kind: "text", at: sent, text: "Add a chart" };
    const asking = busyBot([ask, intro, next]);
    render({ ...asking, turnStartedAt: sent, tasks: asking.tasks!.map((task) => ({ ...task, turnStartedAt: sent })) });
    expect(mascot()).not.toBeNull();
    expect(host.querySelector("[data-turn-silent]")).toBeNull();
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(host.querySelector("[data-turn-silent]")?.textContent).toBe("nothing new for 3 min");
  });

  it.each([true, false])("says only what the turn waits for while it waits for its place (advanced: %s)", (advanced) => {
    mode.advanced = advanced;
    const wait: Message = { id: "wait", role: "bot", kind: "activity", at: started + 72_000, tool: { name: "notice:Waiting for memory on this Cloud. Running now: 2. Ahead of this one: 0." } };
    render(busyBot([ask, wait]));
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(statusLine()).toContain("Waiting for memory on this Cloud.");
    expect(host.querySelector("[data-turn-silent]")).toBeNull();
  });

  describe.each([true, false])("a reply after a long pause (advanced: %s)", (advanced) => {
    const words = (delta: string) => engine({ type: "content.delta", streamKind: "assistant_text", delta } as Partial<RuntimeEvent>);
    const silence = () => host.querySelector("[data-turn-silent]")?.textContent;
    beforeEach(() => {
      mode.advanced = advanced;
      engine({ type: "turn.started" });
      words("I'll build");
      render(busyBot([ask]));
      act(() => void vi.advanceTimersByTime(5 * 60_000));
      expect(silence()).toBe("nothing new for 5 min");
    });

    it("stops saying nothing new came with the next word of the same reply", () => {
      words(" the dashboard");
      expect(silence()).toBeUndefined();
    });

    it("counts again from a reconnect that had to catch up, since what came meanwhile was not seen", () => {
      act(() => publishMissedFrames());
      expect(silence()).toBeUndefined();
      act(() => void vi.advanceTimersByTime(3 * 60_000));
      expect(silence()).toBe("nothing new for 3 min");
    });

    it("says nothing about silence while the connection is down, and keeps the count when nothing was missed", () => {
      stream.connected = false;
      render(busyBot([ask]));
      expect(silence()).toBeUndefined();
      act(() => void vi.advanceTimersByTime(60_000));
      expect(silence()).toBeUndefined();
      stream.connected = true;
      render(busyBot([ask]));
      expect(silence()).toBe("nothing new for 6 min");
    });
  });
});

describe.each([true, false])("a tool call that does not return (advanced: %s)", (advanced) => {
  const at = started + 72_000;
  const row = (itemId: string, name: string, tool: Partial<NonNullable<Message["tool"]>> = {}, begun = at): Message =>
    ({ id: `row-${itemId}`, role: "bot", kind: "activity", at: begun, turnId: "t1", tool: { name, itemId, ...tool } });
  const linear = row("linear", "mcp__linear__list_issues");
  const named = advanced ? "List issues" : "Working in Linear";
  const begin = (itemId: string) => engine({ type: "item.started", itemType: "tool", itemId, title: "tool" } as Partial<RuntimeEvent>);
  const end = (itemId: string) => engine({ type: "item.completed", itemType: "tool", itemId, ok: true } as Partial<RuntimeEvent>);
  /** Claude Code sends a heartbeat every 30 s while a tool runs. */
  const beat = (seconds: number) => { for (let past = 0; past < seconds; past += 30) { act(() => void vi.advanceTimersByTime(30_000)); engine({ type: "item.updated", itemType: "tool" } as Partial<RuntimeEvent>); } };
  const long = () => host.querySelector("[data-turn-silent]")?.textContent;
  beforeEach(() => {
    mode.advanced = advanced;
    engine({ type: "turn.started" });
  });

  it("is named with its minutes from two minutes on, though its engine keeps sending heartbeats, and goes with its result", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    beat(90);
    expect(long()).toBeUndefined();
    beat(30);
    expect(statusLine()).toContain(`${named} · still running, 2 min`);
    beat(8 * 60);
    expect(statusLine()).toContain(`${named} · still running, 10 min`);
    beat(60 * 60);
    expect(long()).toBe("still running, 1 h");

    end("linear");
    render(busyBot([ask, { ...linear, tool: { ...linear.tool!, ok: true } }]));
    expect(long()).toBeUndefined();
  });

  it("says so in place of the silence of an engine that sends no heartbeat, and beside a command's own state", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    act(() => void vi.advanceTimersByTime(5 * 60_000));
    expect(long()).toBe("still running, 5 min");

    const step = { activity: "command" as const, target: "npm run build" };
    engine({ type: "turn.progress", itemId: "build", ...step, quiet: { kind: "idle" } } as Partial<RuntimeEvent>);
    begin("build");
    render(busyBot([ask, { ...linear, tool: { ...linear.tool!, ok: true } }, row("build", "Bash", { step }, Date.now())]));
    expect(statusLine()).toContain("Running npm run build · idle, no output yet");
    expect(long()).toBeUndefined();
    beat(3 * 60);
    expect(statusLine()).toContain("Running npm run build · idle, no output yet · still running, 3 min");
  });

  it("is still named once a call made beside it has ended, but not once the turn went on to later steps", () => {
    begin("linear");
    begin("read");
    end("read");
    const read = row("read", "Read", { ok: true }, at + 1_000);
    render(busyBot([ask, linear, read]));
    beat(3 * 60);
    expect(statusLine()).toContain(`${named} · still running, 3 min`);
    begin("later");
    end("later");
    render(busyBot([ask, linear, read, row("later", "Read", { ok: true }, at + 3 * 60_000)]));
    expect(long()).toBeUndefined();
  });

  it("counts from the person's answer, not from the question", () => {
    begin("linear");
    const card = { id: "card", role: "bot", kind: "options", at: at + 1_000, turnId: "t1", card: { title: "Allow?", options: [], requestId: "r1" } } as unknown as Message;
    engine({ type: "request.opened", requestId: "r1", requestType: "permission", tool: "linear", summary: "" } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(20 * 60_000));
    engine({ type: "request.resolved", requestId: "r1", behavior: "allow", source: "user" } as Partial<RuntimeEvent>);
    render(busyBot([ask, linear, card]));
    beat(90);
    expect(long()).toBeUndefined();
    beat(30);
    expect(long()).toBe("still running, 2 min");
  });

  it("is known after the window reloads from when its row was made, unless it may have waited for the person", () => {
    resetTurnLive();
    act(() => void vi.advanceTimersByTime(12 * 60_000));
    render(busyBot([ask, linear]));
    expect(statusLine()).toContain(`${named} · still running, 12 min`);
    const card = { id: "card", role: "bot", kind: "options", at: at + 1_000, turnId: "t1", card: { title: "Allow?", options: [], requestId: "r1" } } as unknown as Message;
    render(busyBot([ask, linear, card]));
    expect(long()).toBeUndefined();
  });

  it("is not said while the connection is down, nor just after missed frames, when it may have ended meanwhile", () => {
    begin("linear");
    render(busyBot([ask, linear]));
    beat(5 * 60);
    stream.connected = false;
    render(busyBot([ask, linear]));
    expect(long()).toBeUndefined();
    act(() => publishMissedFrames());
    stream.connected = true;
    render(busyBot([ask, linear]));
    expect(long()).toBeUndefined();
    beat(30);
    expect(long()).toBe("still running, 5 min");
  });
});

describe.each([true, false])("a My Cloud bot's silence, on a stream of its own (advanced: %s)", (advanced) => {
  type Stream = ReturnType<NonNullable<Parameters<typeof keepLive>[2]>["createEventSource"]>;
  let streams: Stream[], shown: boolean, awake: boolean, page: EventTarget;
  const silence = () => host.querySelector("[data-turn-silent]")?.textContent;
  const arrives = (frame: object) => act(() => streams.at(-1)!.onmessage?.({ data: JSON.stringify(frame) }));
  const words = () => arrives({ kind: "runtime", event: { eventId: `e${++seq}`, provider: "claudeAgent", threadId: THREAD, createdAt: "", turnId: "t1", type: "content.delta", streamKind: "assistant_text", delta: "more " } });
  const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
  const healthy = async (seconds: number) => { for (let past = 0; past < seconds; past += 15) { await pass(15); arrives({ kind: "ping" }); } };
  const setShown = (next: boolean) => act(() => { shown = next; page.dispatchEvent(new Event("visibilitychange")); });

  beforeEach(() => {
    mode.advanced = advanced;
    [streams, shown, awake, page] = [[], true, true, new EventTarget()];
    keepLive("cloud:bot", () => {}, {
      createEventSource: () => { const stream: Stream = { onopen: null, onerror: null, onmessage: null, close: () => {} }; streams.push(stream); return stream; },
      visible: () => shown, awake: async () => awake, target: page as unknown as Window,
    });
    streams[0]!.onopen?.();
    arrives({ kind: "hello", resumed: false });
    words();
    render({ ...busyBot([ask]), id: "cloud:bot" });
  });
  afterEach(() => resetPlaceChatForTest());

  it("is said at two minutes while the stream's pings keep coming, and ends with the next word", async () => {
    await healthy(105);
    expect(silence()).toBeUndefined();
    await healthy(15);
    expect(silence()).toBe("nothing new for 2 min");
    words();
    expect(silence()).toBeUndefined();
  });

  it("is never said once the stream goes dead without closing, and counts from its first frame after that", async () => {
    for (let past = 0; past < 5 * 60; past += 15) { await pass(15); expect(silence()).toBeUndefined(); }
    arrives({ kind: "ping" });
    await healthy(105);
    expect(silence()).toBeUndefined();
    await healthy(15);
    expect(silence()).toBe("nothing new for 2 min");
  });

  it("is not said after the window was hidden until the stream is back, and counts from then", async () => {
    await healthy(120);
    expect(silence()).toBe("nothing new for 2 min");
    awake = false;
    setShown(false);
    await pass(170);
    setShown(true);
    expect(silence()).toBeUndefined();
    await pass(15);
    expect(silence()).toBeUndefined();
    awake = true;
    await pass(10);
    expect(streams, "the look again found My Cloud awake").toHaveLength(2);
    arrives({ kind: "hello", resumed: true });
    expect(silence()).toBeUndefined();
    await healthy(105);
    expect(silence()).toBeUndefined();
    await healthy(15);
    expect(silence()).toBe("nothing new for 2 min");
  });

  it("goes with the stream when it drops", async () => {
    await healthy(120);
    expect(silence()).toBe("nothing new for 2 min");
    awake = false;
    act(() => streams[0]!.onerror?.());
    expect(silence()).toBeUndefined();
  });
});

describe("the mascot and its status line through a long turn", () => {
  it("stays after the bot's words while the engine writes a file, saying what and how much", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.completed", itemType: "assistant_text", text: intro.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot(), "the bot said a sentence mid-turn: the mascot must not vanish").not.toBeNull();
    expect(statusLine()).toBe("Working · 1m 12s");

    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", bytes: 0 } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 14 * 1024 + 300 } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Working · 1m 12s · Writing index.html · 14 KB");

    // Ten silent minutes: no frame, no row. Nothing times the mascot out; the line says how long it has been quiet.
    act(() => void vi.advanceTimersByTime(10 * 60_000));
    expect(mascot()).not.toBeNull();
    expect(statusLine()).toBe("Working · 11m 12s · Writing index.html · 14 KB · nothing new for 10 min");
  });

  it("stays through a long silent tool, keeping the call's own words while it runs", () => {
    const bash: Message = { id: "bash", role: "bot", kind: "activity", at: started + 6_000, turnId: "t1", tool: { name: "Bash", itemId: "toolu_bash" } };
    engine({ type: "turn.progress", activity: "command", itemId: "toolu_bash", bytes: 20 } as Partial<RuntimeEvent>);
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_bash", title: "Bash" } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, bash]));
    expect(statusLine()).toBe("Working · 1m 12s · 1 step · Running a command");
    for (let beat = 0; beat < 20; beat++) {
      act(() => void vi.advanceTimersByTime(30_000));
      engine({ type: "item.updated", itemType: "tool" } as Partial<RuntimeEvent>);
    }
    expect(mascot()).not.toBeNull();
    expect(statusLine()).toBe("Working · 11m 12s · 1 step · Running a command · still running, 10 min");

    engine({ type: "item.completed", itemType: "tool", itemId: "toolu_bash", ok: true } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, { ...bash, tool: { ...bash.tool!, ok: true } }]));
    expect(statusLine(), "with nothing reported, the line is its timer and how many steps the turn took").toBe("Working · 11m 12s · 1 step");
  });

  it("clears when the turn ends, even before busy winds down", () => {
    engine({ type: "turn.progress", activity: "write", itemId: "toolu_write", file: "index.html", bytes: 15_000 } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro]));
    expect(mascot()).not.toBeNull();

    const done: Message = { id: "done", role: "bot", kind: "text", at: started + 80_000, text: "Done: index.html is ready.", turnId: "t1" };
    engine({ type: "item.started", itemType: "tool", itemId: "toolu_write", title: "Write" } as Partial<RuntimeEvent>);
    engine({ type: "item.completed", itemType: "tool", itemId: "toolu_write", ok: true } as Partial<RuntimeEvent>);
    engine({ type: "item.completed", itemType: "assistant_text", text: done.text! } as Partial<RuntimeEvent>);
    render(busyBot([ask, intro, done]));
    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    act(() => void vi.advanceTimersByTime(600));
    expect(mascot(), "the reply settled and the turn ended: busy is still on, the mascot is not").toBeNull();
    expect(statusLine()).toBeNull();

    render(busyBot([ask, intro, done], false));
    expect(mascot()).toBeNull();
  });

  it("hides while the bot waits on the person, and the next turn starts clean", () => {
    engine({ type: "turn.progress", activity: "edit", itemId: "toolu_edit", file: "app.ts", bytes: 2048 } as Partial<RuntimeEvent>);
    const asking = busyBot([ask, intro]);
    render({ ...asking, activity: "waiting-on-you", tasks: asking.tasks!.map((task) => ({ ...task, activity: "waiting-on-you" })) });
    expect(mascot()).toBeNull();

    engine({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    const next: Message = { id: "next", role: "user", kind: "text", at: started + 90_000, text: "Add a chart" };
    render(busyBot([ask, intro, next]));
    expect(statusLine(), "a new prompt shows the line before the new turn's first frame").toBe("Working · 1m 12s");
    engine({ type: "turn.started", turnId: "t2" } as Partial<RuntimeEvent>);
    engine({ type: "content.delta", turnId: "t2", streamKind: "reasoning_text", delta: "Plan the chart" } as Partial<RuntimeEvent>);
    expect(statusLine()).toBe("Working · 1m 12s · Thinking");
  });
});

describe("what the bot is doing right now", () => {
  const search: Message = { id: "search", role: "bot", kind: "activity", at: started + 4_000, turnId: "t1",
    tool: { name: "WebSearch", itemId: "s1", ok: true, step: { activity: "web", target: "Acme construction leads" } } };
  const bash: Message = { id: "bash", role: "bot", kind: "activity", at: started + 6_000, turnId: "t1",
    tool: { name: "Bash", itemId: "b1", step: { activity: "command", target: "scrape.py", detail: "python3 scrape.py --pages 40" } } };
  const toggle = () => host.querySelector<HTMLButtonElement>(".turn-presence button[aria-expanded]");
  const steps = () => [...host.querySelectorAll("[data-now-step]")].map((step) => `${step.getAttribute("data-now-step")}: ${step.querySelector("[dir=auto]")?.textContent}`);

  it("shows a confirmed count in Simple mode alongside the current action", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    render(busyBot([ask, search, bash]));
    expect(statusLine()).toBe("Running scrape.py · 1 step done");
    render(busyBot([ask, search, { ...bash, tool: { ...bash.tool!, ok: false } }]));
    expect(statusLine()).toContain("1 step done · 1 failed");
    act(() => void vi.advanceTimersByTime(3 * 60_000));
    expect(statusLine(), "one part after the phrase, so the line stays one line in a narrow window").toMatch(/^[^·]+ · nothing new for 3 min$/);
  });

  it("names the step, says how it is doing, and unfolds the ask's steps with a way into the Activity panel at this run", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", detail: "python3 scrape.py --pages 40", quiet: { kind: "busy" } } as Partial<RuntimeEvent>);
    render(busyBot([ask, search, bash]));
    expect(statusLine()).toBe("Working · 1m 12s · 1 step · Running scrape.py · busy, no output yet");
    expect(host.querySelector("[data-turn-now]")?.getAttribute("title")).toBe("python3 scrape.py --pages 40");
    expect(toggle()?.getAttribute("aria-label")).toBe("What Pepper is doing");
    expect(host.querySelector("[data-now-card]")).toBeNull();

    act(() => toggle()!.click());
    expect(steps()).toEqual(["done: Searched the web for “Acme construction leads”", "now: Running scrape.py"]);
    const seen: Array<ReturnType<typeof useActivityFocus>> = [];
    const probe = createRoot(document.createElement("div"));
    act(() => probe.render(createElement(() => { seen.push(useActivityFocus("bot")); return null; })));
    act(() => [...host.querySelectorAll<HTMLButtonElement>("[data-now-card] button")].find((button) => button.textContent === "Open activity")!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleActivity", open: true });
    expect(seen.at(-1)).toEqual({ botId: "bot", threadId: THREAD, turnId: "t1" });
    act(() => probe.unmount());
  });

  it("shows a running command's last lines of output in the card, and the time since they came on the line", () => {
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", quiet: { kind: "output", at: started + 72_000 - 125_000 },
      tail: ["page 39 of 40", "page 40 of 40"] } as Partial<RuntimeEvent>);
    render(busyBot([ask, bash]));
    expect(statusLine()).toBe("Working · 1m 12s · 1 step · Running scrape.py · last output 2 min ago");
    act(() => toggle()!.click());
    expect(host.querySelector("[data-now-output]")?.textContent).toBe("page 39 of 40\npage 40 of 40");
  });

  it("is the same calm line in Simple mode, where the card unfolds too", () => {
    mode.advanced = false;
    engine({ type: "turn.started" });
    engine({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    engine({ type: "turn.progress", activity: "command", itemId: "b1", target: "scrape.py", quiet: { kind: "idle" } } as Partial<RuntimeEvent>);
    render(busyBot([ask, search, bash]));
    expect(statusLine()).toBe("Running scrape.py · idle, no output yet");
    act(() => toggle()!.click());
    expect(steps()).toEqual(["done: Searched the web for “Acme construction leads”", "now: Running scrape.py"]);
  });
});
