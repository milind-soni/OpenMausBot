// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ answers: [] as Array<{ resolve: () => void; reject: (error: Error) => void }> }));
vi.mock("@/state/api", () => ({
  api: () => new Promise<void>((resolve, reject) => { fixture.answers.push({ resolve, reject }); }),
}));
import { DigestChip } from "./DigestChip";

const files = (putBack?: boolean, kept = true) => ({ changed: ["a.ts"], added: [], deleted: [], kept, ...(putBack === undefined ? {} : { putBack }) });
const messageWith = (digestFiles: ReturnType<typeof files>): Message => ({
  id: "receipt", role: "bot", kind: "digest", at: 1, text: "",
  digest: {
    turnId: "turn", botId: "bot", threadId: "thread", at: Date.now(), durationMs: 100,
    tools: [{ name: "Bash", count: 1, failed: 0 }], toolsDropped: 0, toolCalls: 1,
    files: digestFiles, memory: [], reply: "", hookCoverage: "preview",
  },
});

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.answers = [];
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const render = (message: Message) => act(async () => root.render(createElement(DigestChip, { message, canPutBack: true })));
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  expect(button).toBeTruthy();
  await act(async () => button!.click());
}
const labels = () => [...container.querySelectorAll("button")].map((button) => button.textContent);

it("drops an answer that arrives after the digest changed, even back to what it said before", async () => {
  await render(messageWith(files()));
  await click("Put files back");
  await click("Put back");
  await render(messageWith(files(true)));
  await render(messageWith(files(false)));
  await act(async () => fixture.answers[0]!.resolve());
  expect(labels()).toContain("Put files back");
  expect(labels()).not.toContain("Undo");
});

it("keeps the reason a put-back failed after the digest stops offering it", async () => {
  await render(messageWith(files()));
  await click("Put files back");
  await click("Put back");
  await render(messageWith(files(undefined, false)));
  await act(async () => fixture.answers[0]!.reject(new Error("These files are no longer kept.")));
  expect(labels()).not.toContain("Put files back");
  expect(container.querySelector("[role=alert]")?.textContent).toBe("These files are no longer kept.");
});

it("offers Redo this step only on the step it is given for, and redoes it after a confirm", async () => {
  const onRedo = vi.fn();
  await render(messageWith(files()));
  expect(labels()).not.toContain("Redo this step");
  const renderRedo = (message: Message) => act(async () => root.render(createElement(DigestChip, { message, canPutBack: true, onRedo })));
  await renderRedo(messageWith(files(undefined, false)));
  expect(labels()).not.toContain("Redo this step");
  await renderRedo(messageWith(files()));
  await click("Redo this step");
  expect(container.textContent).toContain("Put this step's files back as they were before it, then run your request again?");
  await click("Cancel");
  expect(onRedo).not.toHaveBeenCalled();
  await click("Redo this step");
  await click("Redo");
  expect(onRedo).toHaveBeenCalledTimes(1);
  expect(fixture.answers).toEqual([]);
  await renderRedo(messageWith(files(true)));
  await click("Redo this step");
  expect(container.textContent).toContain("This step's files are already put back. Run your request again?");
});
