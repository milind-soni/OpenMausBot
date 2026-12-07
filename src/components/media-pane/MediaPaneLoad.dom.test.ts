// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The tab's code failing to load (offline, or an update replaced the chunk) or failing to draw must not take the chat
// down with it, and the next open tries again.
const chunk = vi.hoisted(() => ({ fails: false, crashes: false }));
vi.mock("./MediaPaneContent", () => ({
  MediaPaneContent: () => {
    if (chunk.crashes) throw new Error("draw failed");
    return createElement("p", { "data-testid": "tab" }, "tab");
  },
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), useStore: () => ({ state: { activeView: "chat", forkPanel: null }, dispatch: () => {} }) }));
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ dispatch: () => {}, state: () => ({ forkPanel: null }) }) }));

const { closeFilePreview, openFilePreview } = await import("@/lib/file-preview");
const { FilePreviewPanel } = await import("../FilePreviewPanel");
const { paneSource } = await import("./open-media");
const realLoad = paneSource.load;
paneSource.load = () => chunk.fails ? Promise.reject(new Error("chunk failed")) : realLoad();

const image = { src: "/api/attachments/a.png", name: "a.png" };
const open = (docked: boolean) => openFilePreview({ kind: "image", path: image.src, name: "a.png", message: { threadId: "t1", messageId: "m1" }, media: { kind: "image", image } as never, full: !docked, docked, opener: null });
let host: HTMLDivElement, root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  chunk.fails = false;
  chunk.crashes = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(FilePreviewPanel, { threadId: "t1" })));
});
afterEach(async () => {
  await act(async () => { closeFilePreview(true); root.unmount(); });
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lets a pane beside the chat whose viewer failed to load be closed from the pane", async () => {
  chunk.fails = true;
  await act(async () => { open(true); });
  await vi.waitFor(() => expect(host.querySelector("aside [role=alert]")).not.toBeNull());
  const close = host.querySelector<HTMLElement>("aside [role=alert] button")!;
  expect(close.getAttribute("aria-label")).toBe("Close preview");
  await act(async () => close.click());
  expect(host.querySelector("aside")).toBeNull();
});

it("tries the viewer again on the next open after a failed load", async () => {
  chunk.fails = true;
  await act(async () => { open(false); });
  await vi.waitFor(() => expect(document.body.querySelector("[role=alertdialog]")).not.toBeNull());
  await act(async () => { closeFilePreview(true); });
  chunk.fails = false;
  await act(async () => { open(false); });
  await vi.waitFor(() => expect(document.body.querySelector("[data-testid=tab]")).not.toBeNull());
});

// Last: once the code has loaded it stays loaded.
it("shows a closable notice, with no pane pushed into the chat, when a full view fails to draw", async () => {
  chunk.crashes = true;
  await act(async () => { open(false); });
  const notice = document.body.querySelector<HTMLElement>("[role=alertdialog]")!;
  expect(notice.textContent).toContain("The viewer didn't load");
  expect(host.querySelector("aside")).toBeNull();
  await act(async () => notice.querySelector("button")!.click());
  expect(document.body.querySelector("[role=alertdialog]")).toBeNull();
});
