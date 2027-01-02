// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BubbleEditor } from "@/components/BubbleEditor";
import { forgetKeptDrafts, keptMessageEdit } from "@/lib/kept-drafts";
import { BotEditorStore, type Action, type useStore } from "@/state/store";
import { useMessageEdit } from "./use-message-edit";

const SENT = "Book the small room.", EDITED = "Book the large room, please.";
const sent: Array<Extract<Action, { type: "editMessage" }>> = [];
const dispatch = (action: Action) => { if (action.type === "editMessage") sent.push(action); };
let host: HTMLDivElement, root: Root;

function Chat({ threadId }: { threadId: string }) {
  const { editingId, startEdit, cancelEdit, submitEdit } = useMessageEdit("b1", threadId, dispatch);
  return createElement("div", null,
    ...["m1", "m2"].map((id) => createElement("button", { key: id, onClick: () => startEdit(`${threadId}-${id}`) }, `Edit ${id}`)),
    editingId?.startsWith(threadId) && createElement(BubbleEditor, { key: editingId, threadId, messageId: editingId, initial: SENT, onCancel: cancelEdit, onSubmit: (text: string) => submitEdit(editingId, text) }));
}

const open = (threadId: string) => act(async () => root.render(createElement(BotEditorStore, { value: { state: { bots: [] }, dispatch } as unknown as ReturnType<typeof useStore>, children: createElement(Chat, { threadId }) })));
const click = (label: string) => act(async () => [...host.querySelectorAll("button")].find((one) => one.textContent === label)!.click());
const field = () => host.querySelector("textarea");
const write = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
  field()!.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent.length = 0;
  forgetKeptDrafts();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens an edit again after a look at another chat, and leaves the focus alone", async () => {
  await open("t1"); await click("Edit m1");
  expect(document.activeElement).toBe(field());
  await write(EDITED); await open("t2");
  expect(field()).toBeNull();
  await open("t1");
  expect(field()!.value).toBe(EDITED);
  expect(document.activeElement).not.toBe(field());
  expect(sent).toEqual([]);
});

it("keeps nothing of an edit without changes, a cancelled one, or one left for another message", async () => {
  await open("t1"); await click("Edit m1"); await open("t2"); await open("t1");
  expect(field()).toBeNull();
  await click("Edit m1"); await write(EDITED); await click("Cancel"); await open("t2"); await open("t1");
  expect(field()).toBeNull();
  await click("Edit m1"); await write(EDITED); await click("Edit m2");
  expect(field()!.value).toBe(SENT);
});

it("opens the edit again when it could not be sent, in the chat or after a look at another one", async () => {
  await open("t1"); await click("Edit m1"); await write(EDITED); await click("Send");
  expect(field()).toBeNull();
  expect(keptMessageEdit("t1")).toBeUndefined();
  await act(async () => sent[0]!.onFailed!());
  expect(field()!.value).toBe(EDITED);
  await click("Send"); await open("t2");
  await act(async () => sent[1]!.onFailed!());
  expect(field()).toBeNull();
  await open("t1");
  expect(field()!.value).toBe(EDITED);
  await click("Send"); await open("t2"); await open("t1");
  expect(field()).toBeNull();
});
