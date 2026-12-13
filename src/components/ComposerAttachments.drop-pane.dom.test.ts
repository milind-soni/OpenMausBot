// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAttachments } from "./ComposerAttachments";
import type { Attachment } from "@/lib/composer-attachments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The room feed composer and the open thread panel's composer are on screen together.
describe("a file dropped while a thread panel is open", () => {
  let roots: Root[], main: HTMLElement, panel: HTMLElement;
  const onAddMain = vi.fn(), onAddPanel = vi.fn();
  const onNoticeMain = vi.fn(), onNoticePanel = vi.fn();

  const mount = (
    host: HTMLElement,
    onAdd: (attachments: Attachment[]) => void,
    onNotice: (notice: string | null) => void,
  ) => {
    const root = createRoot(host);
    roots.push(root);
    return act(async () => root.render(createElement(ComposerAttachments, {
      items: [],
      onAdd,
      onRemove: () => {},
      onChangeCitation: () => {},
      onDisplayInChatBox: () => {},
      allowImages: true,
      notice: null,
      onNotice,
      uploadImage: async (file: File) => ({ kind: "image", id: file.name, name: file.name } as unknown as Attachment),
    })));
  };

  const dropTransfer = (x: number, y: number, dataTransfer: Record<string, unknown>) => act(async () => {
    const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      clientX: x,
      clientY: y,
      dataTransfer,
    });
    document.body.dispatchEvent(event);
  });

  const drop = (x: number, y: number) => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" });
    return dropTransfer(x, y, { types: ["Files"], files: [file] });
  };

  beforeEach(async () => {
    roots = [];
    onAddMain.mockClear();
    onAddPanel.mockClear();
    onNoticeMain.mockClear();
    onNoticePanel.mockClear();
    main = document.createElement("main");
    const aside = document.createElement("aside");
    aside.setAttribute("data-thread-panel", "thread-one");
    aside.getBoundingClientRect = () => ({ left: 600, right: 1000, top: 0, bottom: 800, width: 400, height: 800, x: 600, y: 0, toJSON() {} });
    panel = document.createElement("div");
    aside.append(panel);
    document.body.append(main, aside);
    await mount(main, onAddMain, onNoticeMain);
    await mount(panel, onAddPanel, onNoticePanel);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    act(() => roots.forEach((root) => root.unmount()));
    document.body.replaceChildren();
  });

  it("attaches it only to the thread panel's composer when dropped on the panel", async () => {
    await drop(800, 400);
    expect(onAddPanel).toHaveBeenCalledTimes(1);
    expect(onAddMain).not.toHaveBeenCalled();
  });

  it("attaches it only to the main composer when dropped outside the panel", async () => {
    await drop(200, 400);
    expect(onAddMain).toHaveBeenCalledTimes(1);
    expect(onAddPanel).not.toHaveBeenCalled();
  });

  it("falls back to dataTransfer.items when dataTransfer.files is empty", async () => {
    const zip = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], "archive.zip", { type: "application/zip" });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      path: "/tmp/archive.zip",
      name: "archive.zip",
      size: zip.size,
    }), { status: 200, headers: { "content-type": "application/json" } }));
    await dropTransfer(200, 400, {
      types: ["Files"],
      files: [],
      items: [{ kind: "file", getAsFile: () => zip }],
    });
    expect(onAddMain).toHaveBeenCalledTimes(1);
    expect(onAddMain.mock.calls[0]![0]).toMatchObject([{ kind: "file", name: "archive.zip", path: "/tmp/archive.zip" }]);
    expect(onNoticeMain).not.toHaveBeenCalled();
  });

  it("shows a notice on the active composer when a file drop yields no readable files", async () => {
    await act(async () => {
      document.body.dispatchEvent(Object.assign(new Event("dragenter", { bubbles: true, cancelable: true }), {
        dataTransfer: { types: ["Files"], files: [], items: [] },
      }));
    });
    expect(document.body.textContent).toContain("Drop to attach");
    await dropTransfer(200, 400, {
      types: ["Files"],
      files: [],
      items: [{ kind: "file", getAsFile: () => null }],
    });
    expect(document.body.textContent).not.toContain("Drop to attach");
    expect(onAddMain).not.toHaveBeenCalled();
    expect(onNoticeMain).toHaveBeenCalledWith("Couldn't read the dropped file. Use the file picker or drag it directly from your file manager.");
    expect(onNoticePanel).not.toHaveBeenCalled();
  });

  it("ignores non-file drops without showing an overlay or notice", async () => {
    await dropTransfer(200, 400, { types: ["text/plain"], files: [], items: [] });
    expect(onAddMain).not.toHaveBeenCalled();
    expect(onNoticeMain).not.toHaveBeenCalled();
  });
});
