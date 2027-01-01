import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { bots: [] as Bot[], shell: false };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, connected: true, bots: fixture.bots }, dispatch: vi.fn() }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/team-shell", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/team-shell")>(), useTeamShell: () => fixture.shell }));

const { GroupView } = await import("./GroupView");
const { noteTurnEvent, resetTurnLive } = await import("@/state/turn-status");
afterAll(() => vi.unstubAllGlobals());
afterEach(() => { resetTurnLive(); vi.useRealTimers(); fixture.shell = false; fixture.bots = [ada]; });

const ada = { id: "ada", name: "Ada", color: "blue", busy: true, messages: [], notifications: true, unread: false, title: "", description: "", modelSelection: { instanceId: "test", model: "default" } } as unknown as Bot;
fixture.bots = [ada];
const at = Date.UTC(2026, 9, 23, 12);
const ask: Message = { id: "u", role: "user", kind: "text", at, text: "Ada, build the dashboard" };
const said: Message = { id: "a", role: "bot", kind: "text", at: at + 5_000, text: "On it: writing the page now.", from: { botId: "ada", name: "Ada", color: "blue" } };
const room = (messages: Message[], turn: Partial<Group> = { busyBotId: "ada", turnStartedAt: at }): Group => ({
  id: "room", threadId: "room-thread", name: "Planning", memberIds: ["ada"], defaultResponder: { kind: "member", botId: "ada" },
  bulletin: "", unread: false, createdAt: 1, messages, ...turn,
} as unknown as Group);
const draw = (messages: Message[], turn?: Partial<Group>) => renderToStaticMarkup(createElement(GroupView, { group: room(messages, turn) }));
const engine = (type: "turn.progress" | "turn.completed") => noteTurnEvent({
  eventId: type, provider: "claudeAgent", threadId: "room-thread", createdAt: new Date(at).toISOString(), turnId: "t1",
  ...(type === "turn.progress" ? { type, activity: "write", itemId: "w", file: "index.html", bytes: 3 * 1024 } : { type, ok: true }),
} as never);

describe("a room's speaker through a long turn", () => {
  it("keeps the mascot and its status line after the speaker's words until the turn ends", () => {
    expect(draw([ask, said]), "Ada spoke mid-turn: her mascot stays").toContain("turn-presence");
    engine("turn.progress");
    const writing = draw([ask, said]);
    expect(writing).toContain("Writing index.html");
    expect(writing).toContain("3 KB");
    engine("turn.completed");
    expect(draw([ask, said]), "the turn ended: her settled reply needs no mascot").not.toContain("turn-presence");
  });

  it.each([true, false])("says only that a member is busy elsewhere while it waits for them (team layout: %s)", (shell) => {
    fixture.shell = shell;
    vi.useFakeTimers({ now: at });
    engine("turn.completed");
    vi.setSystemTime(at + 20 * 60_000);
    const look: Message = { ...ask, id: "look", at: at + 20 * 60_000 };
    const chip: Message = { id: "chip", role: "bot", kind: "activity", at: look.at, from: said.from!, tool: { name: "Ada is finishing another conversation — will reply here when free", spoken: "Ada is finishing another conversation" } };
    const waiting = draw([ask, said, look, chip], { busyBotId: null, working: true });
    expect(waiting).toContain("data-turn-status");
    expect(waiting).toContain("Ada is finishing another conversation");
    expect(waiting).not.toContain("nothing new");

    const running = draw([ask, said, look], { busyBotId: "ada", working: true, turnStartedAt: look.at - 3 * 60_000 });
    expect(running, "a turn known to have started says how long it has been quiet").toContain("nothing new for 3 min");
  });

  it.each([true, false])("says nothing about silence while the speaker waits for the person's answer (team layout: %s)", (shell) => {
    fixture.shell = shell;
    vi.useFakeTimers({ now: at });
    engine("turn.progress");
    vi.setSystemTime(at + 3 * 60_000);
    const question: Message = { id: "q", role: "bot", kind: "options", at: at + 6_000, from: said.from!, card: { title: "Red or blue?", options: [] } } as unknown as Message;
    fixture.bots = [{ ...ada, activity: "waiting-on-you" }];
    expect(draw([ask, said, question])).not.toContain("nothing new");
    fixture.bots = [{ ...ada, activity: "working" }];
    expect(draw([ask, said]), "a member that is only silent still says so").toContain("nothing new for 3 min");
  });

  it("names a tool call that does not return and says how long it has run, but not while the person is asked", () => {
    vi.useFakeTimers({ now: at + 5 * 60_000 });
    const call: Message = { id: "call", role: "bot", kind: "activity", at: at + 60_000, from: said.from!, tool: { name: "mcp__linear__list_issues", itemId: "linear" } };
    expect(draw([ask, said, call])).toMatch(/List issues.*still running, 4 min/);
    fixture.bots = [{ ...ada, activity: "waiting-on-you" }];
    expect(draw([ask, said, call])).not.toContain("still running");
  });
});
