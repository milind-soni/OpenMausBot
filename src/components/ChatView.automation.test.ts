// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCloudGuest: () => false, useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { t } = await import("@/lib/i18n");

const at = (minute: number) => new Date(2026, 9, 21, 9, minute).getTime();
const line = (runId: string, extra: Partial<NonNullable<Message["automation"]>> = {}): NonNullable<Message["automation"]> => ({
  routineId: "inbox", runId, name: "Inbox brief", trigger: "schedule", executionThreadId: `${runId}-thread`, scheduledFor: at(0), ...extra,
});
const transcript = (tail: Message[]): Message[] => [
  { id: "m1", parentId: null, role: "user", kind: "text", text: "Draft the weekly update.", at: at(1) },
  { id: "m2", parentId: "m1", role: "bot", kind: "text", text: "Here is the draft.", at: at(2), turnId: "t1", turnTerminal: true },
  ...tail,
];
const pepper = (messages: Message[]): Bot => ({
  id: "pepper", threadId: "main", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages, activeLeafId: messages.at(-1)!.id, modelSelection: { instanceId: "test", model: "m" },
  tasks: [
    { threadId: "main", title: "Chat", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" },
    { threadId: "run-1-thread", title: "Inbox brief · Oct 21", createdAt: 2, busy: false, activity: "idle", routineRunId: "run-1", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" },
  ],
});

const dispatch = vi.fn();
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(messages: Message[]) {
  const bot = pepper(messages);
  const state: AppState = {
    ...initialState, connected: true, selectedId: "pepper", bots: [bot],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
  await settle();
}
const caption = (runId: string) => document.querySelector<HTMLElement>(`[data-automation-caption="${runId}"]`);
async function regenerateOffers(): Promise<string[]> {
  const found: string[] = [];
  for (const row of document.querySelectorAll("[data-mid]")) {
    const more = row.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
    if (!more) continue;
    flushSync(() => more.click());
    await settle();
    if ([...row.querySelectorAll("[role=menuitem]")].some((item) => item.textContent === t("chat.regenerate"))) found.push(row.getAttribute("data-mid")!);
    flushSync(() => more.click());
    await settle();
  }
  return found;
}

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("an automation's line in the chat", () => {
  it("lets Advanced mode hide routine updates and open the bot's run history", async () => {
    localStorage.setItem("omb-advanced-mode", "1");
    try {
      await draw(transcript([
        { id: "routine", parentId: "m2", role: "bot", kind: "text", text: "No new calls.", at: at(3), automation: line("run-1") },
        { id: "resolved-tool", parentId: "routine", role: "bot", kind: "options", at: at(4), automation: line("run-1", { copyOf: "tool-1" }), card: { title: "Tool call", subtitle: "Read fixture", options: ["Allow", "Deny"], requestId: "tool-1", tool: "Bash", answered: "allow" } },
        { id: "pending-tool", parentId: "resolved-tool", role: "bot", kind: "options", at: at(5), automation: line("run-1", { copyOf: "tool-2", needsYou: true }), card: { title: "Pending tool call", subtitle: "Read fixture", options: ["Allow", "Deny"], requestId: "tool-2", tool: "Bash" } },
        { id: "approval", parentId: "pending-tool", role: "bot", kind: "text", text: "Please confirm.", at: at(6), automation: line("run-2", { needsYou: true }) },
      ]));
      const button = (name: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)!;
      const trigger = button(t("chat.automation.activity"));
      flushSync(() => trigger.click());
      const panel = document.getElementById(trigger.getAttribute("aria-controls")!)!;
      expect(panel.hidden).toBe(false);
      panel.querySelector<HTMLButtonElement>('[role="switch"]')!.focus();
      flushSync(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);
      flushSync(() => trigger.click());
      flushSync(() => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="' + t("chat.automation.showInChat") + '"]')!.click());
      expect(document.querySelector('[data-mid="routine"]')).toBeNull();
      expect(document.querySelector('[data-mid="approval"]')?.textContent).toContain("Please confirm.");
      expect(document.querySelector('[data-mid="m2"]')?.textContent).toContain("Here is the draft.");
      expect(localStorage.getItem("omb-advanced-chat-automation")).toBe("hide");
      const tools = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="' + t("chat.automation.showTools") + '"]')!;
      expect(tools.getAttribute("aria-checked")).toBe("true");
      expect(document.querySelector('[data-mid="resolved-tool"]')).not.toBeNull();
      flushSync(() => tools.click());
      expect(tools.getAttribute("aria-checked")).toBe("false");
      expect(document.querySelector('[data-mid="resolved-tool"]')).toBeNull();
      expect(document.querySelector('[data-mid="pending-tool"]')).not.toBeNull();
      expect(document.querySelector('[data-mid="approval"]')?.textContent).toContain("Please confirm.");
      flushSync(() => tools.click());

      dispatch.mockClear();
      flushSync(() => button(t("chat.automation.openLogs")).click());
      expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", section: "history", botId: "pepper" });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      flushSync(() => trigger.click());
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      flushSync(() => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="' + t("chat.automation.showInChat") + '"]')!.click());
      expect(document.querySelector('[data-mid="routine"]')?.textContent).toContain("No new calls.");
    } finally {
      localStorage.removeItem("omb-advanced-mode");
      localStorage.removeItem("omb-advanced-chat-automation");
      localStorage.removeItem("omb-advanced-chat-tools");
    }
  });

  it("is the bot's own message under the automation's name, with its run one click away", async () => {
    await draw(transcript([{ id: "r1", parentId: "m2", role: "bot", kind: "text", text: "Acme replied about the order.", at: at(3), automation: line("run-1") }]));
    const label = caption("run-1");
    expect(label?.textContent).toContain("Inbox brief");
    expect(label?.querySelector("time")?.getAttribute("datetime")).toBe(new Date(at(0)).toISOString());
    expect(document.querySelector('[data-mid="r1"]')?.textContent).toContain("Acme replied about the order.");
    const open = label?.querySelector<HTMLButtonElement>("button");
    expect(open?.textContent).toBe(t("chat.automation.openRun"));
    dispatch.mockClear();
    flushSync(() => open!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "pepper", threadId: "run-1-thread" });
    expect(caption("m2")).toBeNull();
  });

  it("gives the routine header a scannable pill-and-divider boundary above the reply without tucking into the message before it", async () => {
    await draw(transcript([{ id: "r1", parentId: "m2", role: "bot", kind: "text", text: "# Morning Summary\n\nAll systems normal.", at: at(3), automation: line("run-1") }]));
    const label = caption("run-1")!;
    expect(label.className).toContain("mt-2");
    expect(label.className).not.toContain("text-[11px]");
    expect(label.querySelector("[data-automation-rule]")?.getAttribute("aria-hidden")).toBe("true");
    const badge = label.querySelector<HTMLElement>("[data-automation-badge]")!;
    expect(badge.className).toContain("ui-chip");
    expect(badge.className).toContain("bg-panel");
    expect(badge.textContent).toContain("Inbox brief");
    expect(badge.querySelector<HTMLElement>('[title="Inbox brief"]')?.textContent).toBe("Inbox brief");
    const open = badge.querySelector<HTMLButtonElement>("button")!;
    expect(open.className).toContain("motion-reduce:transition-none");
    expect(open.className).toContain("focus-visible:outline-focus");
    expect(document.querySelector('[data-mid="r1"]')?.hasAttribute("data-tuck")).toBe(false);
  });

  it("says when the run needs the person or could not finish, and offers no run it cannot open", async () => {
    await draw(transcript([
      { id: "r1", parentId: "m2", role: "bot", kind: "text", text: "Should I send it?", at: at(3), automation: line("run-1", { needsYou: true }) },
      { id: "r2", parentId: "r1", role: "bot", kind: "text", text: "This run didn't finish: signed out.", at: at(4), automation: line("run-gone", { failed: true }) },
    ]));
    expect(caption("run-1")?.textContent).toContain(t("chat.automation.needsYou"));
    expect(caption("run-gone")?.textContent).toContain(t("chat.automation.failed"));
    expect(caption("run-gone")?.querySelector("button")).toBeNull();
  });

  it("never moves Regenerate onto an earlier request's answer when only a tagged teammate answered the latest", async () => {
    const chief = { botId: "chief", name: "Chief", color: "red" as const };
    const asked: Message = { id: "u2", parentId: "m2", role: "user", kind: "text", text: "@Chief and the budget?", at: at(3) };
    await draw(transcript([asked, { id: "c2", parentId: "u2", role: "bot", kind: "text", text: "$4.20 today.", at: at(4), from: chief }]));
    expect(await regenerateOffers()).toEqual([]);
    await draw(transcript([asked, { id: "c2", parentId: "u2", role: "bot", kind: "text", text: "$4.20 today.", at: at(4), from: chief },
      { id: "p2", parentId: "c2", role: "bot", kind: "text", text: "That is under budget.", at: at(5), turnId: "t2", turnTerminal: true }]));
    expect(await regenerateOffers()).toEqual(["p2"]);
  });

  it("never offers Regenerate on a report, which would branch the person's chat away from it", async () => {
    await draw(transcript([]));
    expect(await regenerateOffers()).toEqual(["m2"]);
    await draw(transcript([{ id: "r1", parentId: "m2", role: "bot", kind: "text", text: "Acme replied.", at: at(3), automation: line("run-1") }]));
    expect(await regenerateOffers()).toEqual([]);
  });

  it("stops saying the run needs the person once the copy is answered, or once they wrote after the question", async () => {
    const question = { title: "Your bot has a question", subtitle: "Which account?", options: ["Work", "Home"], requestId: "ask-1", requestType: "question" as const };
    await draw(transcript([{ id: "c1", parentId: "m2", role: "bot", kind: "options", at: at(3), automation: line("run-1", { needsYou: true }), card: { ...question, answered: "answer" } }]));
    expect(caption("run-1")?.textContent).not.toContain(t("chat.automation.needsYou"));
    await draw(transcript([
      { id: "r1", parentId: "m2", role: "bot", kind: "text", text: "Should I send it?", at: at(3), automation: line("run-1", { needsYou: true }) },
      { id: "u1", parentId: "r1", role: "user", kind: "text", text: "Yes, send it.", at: at(4) },
    ]));
    expect(caption("run-1")?.textContent).not.toContain(t("chat.automation.needsYou"));
  });

  it("keeps saying a named sign-in needs the person, whatever they write, until the server settles it", async () => {
    const named = (needsYou: boolean): Message[] => transcript([
      { id: "r1", parentId: "m2", role: "bot", kind: "text", text: "I need you to sign in to example.com.", at: at(3), automation: line("run-1", { copyOf: "card-1", ...(needsYou ? { needsYou: true as const } : {}) }) },
      { id: "u1", parentId: "r1", role: "user", kind: "text", text: "Thanks.", at: at(4) },
    ]);
    await draw(named(true));
    expect(caption("run-1")?.textContent).toContain(t("chat.automation.needsYou"));
    await draw(named(false));
    expect(caption("run-1")?.textContent).not.toContain(t("chat.automation.needsYou"));
  });

  it("puts one header over a report and the widget its run showed, and a header over a widget shown alone", async () => {
    const card = (id: string, parentId: string): Message => ({
      id, parentId, role: "bot", kind: "widget", text: "Pick a time", at: at(4), automation: line("run-1", { copyOf: "shown-1" }),
      widget: { v: 1, root: { type: "Card", id: "n1", children: [{ type: "Text", id: "n2", value: "Pick a time" }] } },
    });
    const headers = () => document.querySelectorAll('[data-automation-caption="run-1"]');
    await draw(transcript([{ id: "r1", parentId: "m2", role: "bot", kind: "text", text: "Two tables are free.", at: at(3), automation: line("run-1") }, card("w1", "r1")]));
    expect(headers()).toHaveLength(1);
    expect(document.querySelector('[data-mid="r1"]')?.contains(headers()[0]!)).toBe(true);
    await vi.waitFor(() => expect(document.querySelector('[data-mid="w1"]')?.textContent).toContain("Pick a time"));
    await draw(transcript([card("w1", "m2")]));
    expect(headers()).toHaveLength(1);
    expect(document.querySelector('[data-mid="w1"]')?.contains(headers()[0]!)).toBe(true);
  });

  it("labels a copy of a card the run waits on the same way", async () => {
    await draw(transcript([{
      id: "c1", parentId: "m2", role: "bot", kind: "options", at: at(3), automation: line("run-1", { needsYou: true }),
      card: { title: "Your bot has a question", subtitle: "Which account should I check?", options: ["Work", "Home"], requestId: "ask-1", requestType: "question" },
    }]));
    expect(caption("run-1")?.textContent).toContain("Inbox brief");
    expect(document.querySelector('[data-mid="c1"]')?.textContent).toContain("Which account should I check?");
  });
});
