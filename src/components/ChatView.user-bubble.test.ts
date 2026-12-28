import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { noteTurnEvent, resetTurnLive } from "@/state/turn-status";

const fixture = vi.hoisted(() => ({ colorMine: false, advanced: false }));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test" } as InstanceInfo] }, dispatch: vi.fn() }) };
});
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => false, useShowThreadsChoice: () => false, setShowThreads: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./CitationUI", () => ({ CitationSelectionToolbar: () => null, SentCitations: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: () => null }));
vi.mock("@/lib/user-bubble-preference", () => ({ useColorUserBubbles: () => fixture.colorMine }));

const { ChatView } = await import("./ChatView");
const { MAUS_COLORS } = await import("@/lib/mascot");

const bot: Bot = {
  id: "bot", threadId: "selected", name: "Sample", title: "", description: "", color: "yellow",
  notifications: true, unread: false, busy: false, messages: [
    { id: "u", role: "user", kind: "text", at: 1, text: "hello from me" },
    { id: "b", role: "bot", kind: "text", at: 2, text: "hello back" },
  ],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};

afterEach(() => { fixture.colorMine = false; fixture.advanced = false; resetTurnLive(); vi.unstubAllGlobals(); });

beforeEach(() => {
  vi.stubGlobal("window", {});
});

describe("bot-colored user bubbles", () => {
  it("keeps the skin bubble when the setting is off", () => {
    const html = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(html).toContain("bg-bubble-user");
    expect(html).not.toContain("user-bubble-colored");
    expect(html).toContain("hello from me");
  });

  it("hands the person's bubble the bot's hue for the stylesheet to tint, and nothing to the bot's own", () => {
    fixture.colorMine = true;
    const html = renderToStaticMarkup(createElement(ChatView, { bot }));
    const mine = html.match(/<div[^>]*data-look="user-bubble"[^>]*>/)?.[0] ?? "";
    expect(mine).toContain("user-bubble-colored");
    expect(mine).toContain(`style="--bubble-hue:${MAUS_COLORS.yellow}"`);
    expect(html.match(/--bubble-hue/g)).toHaveLength(1);
    expect(html).toContain("hello from me");
  });
});

it("marks a steered message as sent mid-turn without claiming the bot read it", () => {
  const steered: Bot = {
    ...bot,
    messages: [{ ...bot.messages[0]!, steered: true }, bot.messages[1]!],
  };
  const html = renderToStaticMarkup(createElement(ChatView, { bot: steered }));

  expect(html).toContain(">sent mid-turn</div>");
  expect(html).not.toContain("It saw this before its next step");
});

it("says a steered line is waiting on the current step while that step is still running", () => {
  noteTurnEvent({
    type: "turn.progress", eventId: "e1", provider: "codex", threadId: "selected",
    createdAt: "2026-10-04T00:00:00.000Z", activity: "command", target: "sleep 30",
  });
  const steered: Bot = {
    ...bot,
    busy: true,
    tasks: [{ ...bot.tasks![0]!, busy: true, activity: "working" }],
    messages: [{ ...bot.messages[0]!, steered: true }],
  };
  const html = renderToStaticMarkup(createElement(ChatView, { bot: steered }));
  expect(html).toContain("Waiting for Running sleep 30 to finish");
  expect(html).not.toContain(">sent mid-turn</div>");
  expect(html).not.toContain("It saw this");
});

it("shows an unconfirmed follow-up on its own line without claiming success or failure", () => {
  const followUp: Bot = {
    ...bot,
    messages: [{ ...bot.messages[0]!, steered: true, steerUnconfirmed: true }, bot.messages[1]!],
  };
  const html = renderToStaticMarkup(createElement(ChatView, { bot: followUp }));
  expect(html.match(/Delivery unconfirmed/g)).toHaveLength(1);
  expect(html).not.toContain(">sent mid-turn</div>");
  expect(html).not.toContain("tool-activity");
});

it.each([false, true])("shows an unconfirmed addition on the receiving bot's row (folded: %s)", (folded) => {
  const text = folded ? "Include the results. ".repeat(10) : "Include the results.";
  const message = { ...bot.messages[0]!, text, peerAsk: { botId: "lead", name: "Lead" }, steered: true, steerUnconfirmed: true } as const;
  const html = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, messages: [message] } }));
  expect(html.includes('data-testid="peer-compact"')).toBe(folded);
  expect(html.match(/Delivery unconfirmed/g)).toHaveLength(1);
});

it.each([["Simple", false], ["Advanced", true]] as const)("finishes the bot's bubble with the sheen and inset line in %s mode, and not the person's", (_mode, advanced) => {
  fixture.advanced = advanced;
  const html = renderToStaticMarkup(createElement(ChatView, { bot }));
  const classOf = (look: string) => html.match(new RegExp(`<div[^>]*data-look="${look}"[^>]*>`))?.[0].match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
  expect(classOf("bot-bubble")).toEqual(expect.arrayContaining(["bg-card", "bubble-finish"]));
  expect(classOf("user-bubble")).not.toContain("bubble-finish");
});
