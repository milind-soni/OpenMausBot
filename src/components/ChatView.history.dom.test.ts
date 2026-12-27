// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi, type TestContext } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");

async function mountChat(onTestFinished: TestContext["onTestFinished"]): Promise<HTMLElement> {
  const messages = Array.from({ length: 5 }, (_, index): Message => ({
    id: `m${index}`, parentId: index > 0 ? `m${index - 1}` : undefined, role: index % 2 === 0 ? "bot" : "user",
    kind: "text", text: `Message ${index}`, at: 1_000 + index,
  }));
  const bot: Bot = {
    id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "", color: "green",
    notifications: true, unread: false, busy: false, messages, activeLeafId: messages.at(-1)?.id,
    modelSelection: { instanceId: "test", model: "m" },
  };
  const value = {
    state: {
      ...initialState, connected: true, selectedId: bot.id, bots: [bot],
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
    },
    dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
  return host;
}

it("marks the frame while the header has faded: the transcript's rules read it there", async ({ onTestFinished }) => {
  const host = await mountChat(onTestFinished);
  const scroller = host.querySelector<HTMLElement>(".glass-scroller")!;
  const frame = scroller.closest("[data-glass-frame]")!;
  Object.defineProperties(scroller, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
  const scrollTo = async (top: number) => {
    scroller.scrollTop = top;
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
  };
  await scrollTo(1500);
  expect(frame.hasAttribute("data-chathead-faded")).toBe(false);
  await scrollTo(900);
  expect(frame.hasAttribute("data-chathead-faded")).toBe(true);
  expect(host.querySelector('[data-look="chat-header"]')!.classList).toContain("opacity-0");
  await scrollTo(1500);
  expect(frame.hasAttribute("data-chathead-faded")).toBe(false);
  expect(host.querySelector('[data-look="chat-header"]')!.classList).not.toContain("opacity-0");
});

it("marks every row above the person's newest message as earlier, and shows them at full strength", async ({ onTestFinished }) => {
  const host = await mountChat(onTestFinished);
  const style = document.createElement("style");
  style.textContent = readFileSync("src/hierarchy.css", "utf8");
  document.head.append(style);
  onTestFinished(() => style.remove());
  const history = host.querySelector<HTMLElement>('[data-mid="m0"] > *')!;
  // Earlier messages show at full strength: only the rows are marked, for the burger pill's hover rule.
  expect(getComputedStyle(history).opacity).not.toBe("0.6");

  const earlier = [...host.querySelectorAll<HTMLElement>("[data-mid]")].filter((row) => row.hasAttribute("data-earlier")).map((row) => row.dataset.mid);
  expect(earlier).toEqual(["m0", "m1", "m2"]);
  expect(host.querySelector('[data-mid="m3"]')?.hasAttribute("data-earlier")).toBe(false);
  expect(host.querySelector('[data-mid="m4"]')?.hasAttribute("data-earlier")).toBe(false);
});
