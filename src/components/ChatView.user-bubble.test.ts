import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ colorMine: false, advanced: false, themed: false }));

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
vi.mock("@/lib/theme/runtime", () => ({ subscribeTheme: () => () => {}, wornTheme: () => fixture.themed ? {} : null }));

const { ChatView } = await import("./ChatView");
const { userBubbleTone } = await import("@/lib/user-bubble-tone");

const bot: Bot = {
  id: "bot", threadId: "selected", name: "Sample", title: "", description: "", color: "yellow",
  notifications: true, unread: false, busy: false, messages: [
    { id: "u", role: "user", kind: "text", at: 1, text: "hello from me" },
    { id: "b", role: "bot", kind: "text", at: 2, text: "hello back" },
  ],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};

afterEach(() => { fixture.colorMine = false; fixture.advanced = false; fixture.themed = false; vi.unstubAllGlobals(); });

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

  it("paints the person's bubble in one flat tone of the bot, with readable text", () => {
    fixture.colorMine = true;
    const tone = userBubbleTone("yellow");
    const html = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(html).toContain("user-bubble-colored");
    expect(html).toContain(`background-color:${tone.background}`);
    expect(html).toContain("background-image:none");
    expect(html).not.toContain(tone.gradient);
    expect(html).toContain(`--color-ink:${tone.ink}`);
    expect(html).toContain("hello from me");
    const mine = html.indexOf("user-bubble-colored");
    const reply = html.indexOf("hello back");
    expect(mine).toBeGreaterThan(-1);
    expect(html.slice(reply - 80, reply)).not.toContain(tone.background);
  });

  it("lets an active custom theme own the user's bubble tokens", () => {
    fixture.colorMine = true;
    fixture.themed = true;
    const html = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(html).toContain("bg-bubble-user");
    expect(html).not.toContain("user-bubble-colored");
    const bubble = html.match(/<div[^>]*data-look="user-bubble"[^>]*>/)?.[0] ?? "";
    expect(bubble).not.toContain("style=");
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

it.each([["Simple", false], ["Advanced", true]] as const)("finishes the bot's bubble with the sheen and inset line in %s mode, and not the person's", (_mode, advanced) => {
  fixture.advanced = advanced;
  const html = renderToStaticMarkup(createElement(ChatView, { bot }));
  const classOf = (look: string) => html.match(new RegExp(`<div[^>]*data-look="${look}"[^>]*>`))?.[0].match(/class="([^"]*)"/)?.[1]?.split(" ") ?? [];
  expect(classOf("bot-bubble")).toEqual(expect.arrayContaining(["bg-card", "bubble-finish"]));
  expect(classOf("user-bubble")).not.toContain("bubble-finish");
});
