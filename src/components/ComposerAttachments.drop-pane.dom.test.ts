// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerAttachments } from "./ComposerAttachments";
import type { Attachment } from "@/lib/composer-attachments";

// The room feed composer and the open thread panel's composer are on screen together.
describe("a file dropped while a thread panel is open", () => {
  let roots: Root[], main: HTMLElement, panel: HTMLElement;
  const onAddMain = vi.fn(), onAddPanel = vi.fn();

  const mount = (host: HTMLElement, onAdd: (attachments: Attachment[]) => void) => {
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
      onNotice: () => {},
      uploadImage: async (file: File) => ({ kind: "image", id: file.name, name: file.name } as unknown as Attachment),
    })));
  };

  const drop = (x: number, y: number) => act(async () => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], "photo.png", { type: "image/png" });
    const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
      clientX: x,
      clientY: y,
      dataTransfer: { types: ["Files"], files: [file] },
    });
    document.body.dispatchEvent(event);
  });

  beforeEach(async () => {
    roots = [];
    onAddMain.mockClear();
    onAddPanel.mockClear();
    main = document.createElement("main");
    const aside = document.createElement("aside");
    aside.setAttribute("data-thread-panel", "thread-one");
    aside.getBoundingClientRect = () => ({ left: 600, right: 1000, top: 0, bottom: 800, width: 400, height: 800, x: 600, y: 0, toJSON() {} });
    panel = document.createElement("div");
    aside.append(panel);
    document.body.append(main, aside);
    await mount(main, onAddMain);
    await mount(panel, onAddPanel);
  });
  afterEach(() => {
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
});
