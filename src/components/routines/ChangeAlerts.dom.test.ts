// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (load) => {
  const original = await load<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch }) };
});
vi.mock("../RoutineScheduleNote", () => ({ RoutineScheduleNote: () => null }));

const { ChangeAlerts } = await import("./ChangeAlerts");
const { useBotMessageMenu } = await import("../message-menu");
const bot: Bot = {
  id: "atlas", threadId: "atlas-thread", name: "Atlas", title: "", description: "", color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "claude", model: "fake" },
};

it("reviews real sources and a schedule before creating anything and offers an immediate pause", async () => {
  fixture.api.mockResolvedValue({ routine: { id: "watch1" } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  function Menu({ id }: { id: string }) {
    const items = useBotMessageMenu({
      text: "A private note. [News](https://www.nasa.gov/news/)\nhttps://www.apple.com/", botId: bot.id, threadId: bot.threadId, messageId: id,
      tts: undefined, localVoice: false, canSpeak: false, canWatch: true, viewRaw: false, onToggleRaw() {}, reply: { author: bot.name, at: 1 },
    });
    const watch = items.find((item) => item.key === "watch");
    return watch ? createElement("button", { onClick: watch.onSelect }, watch.label) : null;
  }
  const open = (id: string) => flushSync(() => root.render(createElement(ChangeAlerts, { bot, enabled: true, children: createElement(Menu, { id }) })));
  const click = (name: string) => flushSync(() => Array.from(document.querySelectorAll("button")).find((button) => button.textContent === name)!.click());
  try {
    open("live:1");
    expect(host.textContent).toBe("");
    open("m1");
    click("Watch for changes…");
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
    click("Cancel");
    expect(fixture.api).not.toHaveBeenCalled();
    click("Watch for changes…");
    flushSync(() => document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!.click());
    flushSync(() => document.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click());
    click("Start watching");
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "routinePatched", routine: { id: "watch1" } }));
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api).toHaveBeenCalledWith("/api/routines", expect.objectContaining({ method: "POST" }));
    const body = JSON.parse(fixture.api.mock.calls[0]![1].body);
    expect(body).toMatchObject({ botId: "atlas", resultsThreadId: "atlas-thread", sameConversation: true, enabled: true, schedule: { type: "daily", weekdays: [1, 2, 3, 4, 5, 6], time: "09:00" } });
    expect(body.prompt).toContain("https://www.nasa.gov/news/");
    expect(body.prompt).not.toMatch(/apple|private note/);
    await vi.waitFor(() => expect(document.body.textContent).toContain("Undo"));
    click("Undo");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateRoutine", routineId: "watch1", patch: { enabled: false } });
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
