// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { ChatFeedback } from "./ChatFeedback";

const { read, write, capacity } = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), capacity: vi.fn() }));
vi.mock("@/lib/memory", () => ({ MEMORY_INDEX: "MEMORY.md", fetchMemoryDoc: read, fetchMemoryOverview: capacity, saveMemoryDoc: write }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterAll(() => vi.unstubAllGlobals());
const node = document.createElement("div");
let root: ReturnType<typeof createRoot>;

async function click(label: string) {
  const button = [...node.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

async function mount(team: boolean, draft = "Use a list instead.") {
  root = createRoot(node);
  const onClose = vi.fn();
  const offer = { team, draft, botId: "scout", threadId: "thread", sendId: "send", answerId: "answer", text: "original" };
  read.mockResolvedValue({ text: "prior", hash: "before" });
  write.mockResolvedValue({ ok: true, doc: { hash: "after" } });
  capacity.mockResolvedValue({ index: { maxLines: 200, maxBytes: 24000 } });
  await act(async () => root.render(createElement(ChatFeedback, { offer, name: "Scout", onClose })));
  return onClose;
}

afterEach(async () => {
  await act(async () => root.unmount());
  vi.resetAllMocks();
});

it.each([false, true])("dismisses without reading or changing memory, Teams=%s", async team => {
  const close = await mount(team);
  expect(node.querySelector("textarea")).toBeNull();
  await click("Review preference");
  expect(node.querySelector("textarea")?.value).toBe("Use a list instead.");
  await click("Just this time");
  expect(close).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it.each([false, true])("saves only reviewed wording and undoes only that revision, Teams=%s", async team => {
  const close = await mount(team);
  await click("Review preference");
  if (team) expect(node.textContent).toContain("Only for your private chats with Scout");
  expect(write).not.toHaveBeenCalled();
  await click("Save preference");
  expect(read).toHaveBeenCalledWith("scout", "MEMORY.md", team);
  expect(write).toHaveBeenCalledWith("scout", "MEMORY.md", "prior\n- User preference for similar tasks: Use a list instead.\n", "before", team);
  await click("Undo");
  expect(write).toHaveBeenLastCalledWith("scout", "MEMORY.md", "prior", "after", team);
  expect(close).toHaveBeenCalledOnce();
});

it("does not offer to store vague feedback verbatim", async () => {
  await mount(false, "");
  await click("Review preference");
  await click("Save preference");
  expect(write).not.toHaveBeenCalled();
});

it("never falls back to shared memory on a failed private write or an edit conflict", async () => {
  await mount(true);
  write.mockResolvedValueOnce({ ok: false, conflict: true }).mockRejectedValueOnce(new Error("access"));
  await click("Review preference");
  await click("Save preference");
  expect(node.textContent).toContain("Memory changed");
  await click("Save preference");
  expect(node.textContent).toContain("Couldn’t save");
  expect(write.mock.calls.map(call => call[4])).toEqual([true, true]);
});

it("keeps a preference out of a truncated index", async () => {
  await mount(false);
  capacity.mockResolvedValue({ index: { maxLines: 1, maxBytes: 100 } });
  await click("Review preference");
  await click("Save preference");
  expect(node.textContent).toContain("Memory is full");
  expect(write).not.toHaveBeenCalled();
});
