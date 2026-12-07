// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

// The tab's code failing to load (offline, or an update replaced the chunk) must not take the chat down with it.
vi.mock("./MediaPaneContent", () => ({ MediaPaneContent: () => { throw new Error("chunk failed"); } }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: { activeView: "chat", forkPanel: null }, dispatch: () => {} }) }));
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ dispatch: () => {}, state: () => ({ forkPanel: null }) }) }));

const { closeFilePreview, openFilePreview } = await import("@/lib/file-preview");
const { FilePreviewPanel } = await import("../FilePreviewPanel");

afterEach(() => { closeFilePreview(true); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

it("shows a closable notice, with no pane pushed into the chat, when a full view's code fails to load", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const image = { src: "/api/attachments/a.png", name: "a.png" };
  openFilePreview({ kind: "image", path: image.src, name: "a.png", message: { threadId: "t1", messageId: "m1" }, media: { kind: "image", image } as never, full: true, docked: false, opener: null });
  await act(async () => root.render(createElement(FilePreviewPanel, { threadId: "t1" })));
  const notice = document.body.querySelector<HTMLElement>("[role=alertdialog]")!;
  expect(notice.textContent).toContain("The viewer didn't load");
  expect(host.querySelector("aside")).toBeNull();
  await act(async () => notice.querySelector("button")!.click());
  expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
  await act(async () => root.unmount());
});
