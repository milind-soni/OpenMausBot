// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useRevealOriginalMenu } from "./RevealOriginalMenu";
import { MessageAttachmentGallery } from "./AttachmentGallery";
import { ChatMarkdown } from "./ChatMarkdown";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  document.body.innerHTML = "";
  delete (window as { ogb?: unknown }).ogb;
  delete (navigator as { clipboard?: unknown }).clipboard;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ORIGINAL = "/home/me/Reports/q3.pdf";

function Attachment() {
  const reveal = useRevealOriginalMenu();
  return createElement("div", null, createElement("button", { type: "button", id: "attachment", ...reveal.targetProps(ORIGINAL) }, "q3.pdf"), reveal.menu);
}

async function mount(element: ReturnType<typeof createElement>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(element));
  return root;
}

const openMenu = (target: Element) => act(async () => {
  target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
});
const menuButton = () => document.querySelector<HTMLButtonElement>("[role=group] button");
const copyButton = () => document.querySelectorAll<HTMLButtonElement>("[role=group] button")[1];
const stubClipboard = (writeText: (text: string) => Promise<void>) =>
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

it("shows the full path above the actions, left to right and selectable", async () => {
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown") };
  const root = await mount(createElement(Attachment));
  await openMenu(document.getElementById("attachment")!);
  const path = document.querySelector<HTMLElement>("[role=group] p")!;
  expect(path.textContent).toBe(ORIGINAL);
  expect(path.getAttribute("dir")).toBe("ltr");
  expect(path.title).toBe(ORIGINAL);
  expect(path.className).toContain("select-text");
  expect([...document.querySelectorAll("[role=group] button")].map(button => button.textContent)).toEqual(["Show in folder", "Copy full path"]);
  expect(document.activeElement).toBe(menuButton());
  act(() => root.unmount());
});

it("copies the exact path, says so for a moment and keeps the menu open", async () => {
  const writeText = vi.fn(async () => undefined);
  stubClipboard(writeText);
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder };
  const root = await mount(createElement(Attachment));
  await openMenu(document.getElementById("attachment")!);
  vi.useFakeTimers();
  await act(async () => { copyButton().click(); });
  expect(writeText).toHaveBeenCalledWith(ORIGINAL);
  expect(copyButton().textContent).toBe("Path copied");
  expect(revealInFolder).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(1200); });
  expect(copyButton().textContent).toBe("Copy full path");
  act(() => root.unmount());
});

it("starts each opening of the menu without the last copy's confirmation", async () => {
  stubClipboard(vi.fn(async () => undefined));
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown") };
  const other = "/home/me/Reports/q4.pdf";
  function TwoAttachments() {
    const reveal = useRevealOriginalMenu();
    return createElement("div", null,
      createElement("button", { type: "button", id: "first", ...reveal.targetProps(ORIGINAL) }, "q3.pdf"),
      createElement("button", { type: "button", id: "second", ...reveal.targetProps(other) }, "q4.pdf"),
      reveal.menu);
  }
  const root = await mount(createElement(TwoAttachments));
  await openMenu(document.getElementById("first")!);
  await act(async () => { copyButton().click(); });
  expect(copyButton().textContent).toBe("Path copied");
  await openMenu(document.getElementById("second")!);
  expect(document.querySelector("[role=group] p")!.textContent).toBe(other);
  expect(copyButton().textContent).toBe("Copy full path");
  await act(async () => { menuButton()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await openMenu(document.getElementById("first")!);
  expect(copyButton().textContent).toBe("Copy full path");
  act(() => root.unmount());
});

it("says when the path could not be copied", async () => {
  stubClipboard(vi.fn(async () => { throw new Error("denied"); }));
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown"), copyText: vi.fn(async () => false) };
  const root = await mount(createElement(Attachment));
  await openMenu(document.getElementById("attachment")!);
  await act(async () => { copyButton().click(); });
  expect(copyButton().textContent).toBe("Could not copy");
  act(() => root.unmount());
});

it("moves a menu that would run past the bottom of the window up until it shows", async () => {
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown") };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 190 } as DOMRect);
  const root = await mount(createElement(Attachment));
  await act(async () => {
    document.getElementById("attachment")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: window.innerHeight - 20 }));
  });
  expect(document.querySelector<HTMLElement>("[role=group]")!.style.top).toBe(`${window.innerHeight - 8 - 190}px`);
  act(() => root.unmount());
});

it("gives focus back to the attachment when Escape closes the menu", async () => {
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder: vi.fn(async () => "shown") };
  const root = await mount(createElement(Attachment));
  const attachment = document.getElementById("attachment")!;
  attachment.focus();
  await openMenu(attachment);
  expect(document.activeElement).toBe(menuButton());
  await act(async () => { menuButton()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(menuButton()).toBeNull();
  expect(document.activeElement).toBe(attachment);
  act(() => root.unmount());
});

it("gives focus back to the attachment after the original was shown", async () => {
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder };
  const root = await mount(createElement(Attachment));
  const attachment = document.getElementById("attachment")!;
  attachment.focus();
  await openMenu(attachment);
  await act(async () => { menuButton()!.click(); });
  expect(revealInFolder).toHaveBeenCalledWith(ORIGINAL);
  expect(menuButton()).toBeNull();
  expect(document.activeElement).toBe(attachment);
  act(() => root.unmount());
});

it("offers the original on a file the reply links inline instead of showing it in the gallery", async () => {
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder };
  const copy = "/data/bot/files/q3.pdf";
  const root = await mount(createElement(ChatMarkdown, {
    text: "Here it is: [q3.pdf](/home/me/Reports/q3.pdf)",
    message: { threadId: "t1", messageId: "m1" },
    delivered: { "q3.pdf": copy },
    originals: { [copy]: ORIGINAL },
  }));
  const link = [...document.querySelectorAll("span[dir=ltr]")].at(-1)!;
  await openMenu(link);
  expect(menuButton()?.textContent).toBe("Show in folder");
  await act(async () => { menuButton()!.click(); });
  expect(revealInFolder).toHaveBeenCalledWith(ORIGINAL);
  act(() => root.unmount());
});

it("reveals an ordinary Windows file link without a delivered attachment", async () => {
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "win32", revealInFolder };
  const root = await mount(createElement(ChatMarkdown, {
    text: "[report](file:///C:/My%20Files/report.pdf)",
    message: { threadId: "t1", messageId: "m1" },
  }));
  const link = [...document.querySelectorAll("button")].find(button => button.textContent === "report")!;
  await openMenu(link);
  expect(menuButton()?.textContent).toBe("Show in folder");
  await act(async () => { menuButton()!.click(); });
  expect(revealInFolder).toHaveBeenCalledWith("C:/My Files/report.pdf");
  act(() => root.unmount());
});

it("reveals the linked file from its gallery chip", async () => {
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "linux", revealInFolder };
  const root = await mount(createElement(MessageAttachmentGallery, {
    text: "[report](/home/me/Reports/quarter%201.pdf)",
    message: { threadId: "t1", messageId: "m1" },
  }));
  const chip = document.querySelector('button[aria-label="Save a copy of quarter 1.pdf"]')!;
  await openMenu(chip);
  await act(async () => { menuButton()!.click(); });
  expect(revealInFolder).toHaveBeenCalledWith("/home/me/Reports/quarter 1.pdf");
  act(() => root.unmount());
});

it("opens a Windows file link in its default app from the right-click menu, and keeps the menu open with the reason when it can't", async () => {
  const openFileInApp = vi.fn(async () => "opened");
  const revealInFolder = vi.fn(async () => "shown");
  (window as { ogb?: unknown }).ogb = { platform: "win32", revealInFolder, openFileInApp };
  const root = await mount(createElement(ChatMarkdown, {
    text: "[report](file:///C:/My%20Files/report.pdf)",
    message: { threadId: "t1", messageId: "m1" },
  }));
  const link = [...document.querySelectorAll("button")].find(button => button.textContent === "report")!;
  await openMenu(link);
  expect([...document.querySelectorAll("[role=group] button")].map(button => button.textContent)).toEqual(["Open in default app", "Show in folder", "Copy full path"]);
  await act(async () => { menuButton()!.click(); });
  expect(openFileInApp).toHaveBeenCalledWith("C:/My Files/report.pdf");
  expect(revealInFolder).not.toHaveBeenCalled();
  expect(document.querySelector("[role=group]")).toBeNull();
  openFileInApp.mockResolvedValueOnce("blocked");
  await openMenu(link);
  await act(async () => { menuButton()!.click(); });
  expect(document.querySelector("[role=group]")?.textContent).toContain("can't be opened from here");
  act(() => root.unmount());
});

it("ignores an answer that arrives after the menu was opened again", async () => {
  const answers: ((result: string) => void)[] = [];
  const openFileInApp = vi.fn(() => new Promise<string>((resolve) => { answers.push(resolve); }));
  (window as { ogb?: unknown }).ogb = { platform: "win32", revealInFolder: vi.fn(async () => "shown"), openFileInApp };
  const root = await mount(createElement(Attachment));
  const attachment = document.getElementById("attachment")!;
  await openMenu(attachment);
  await act(async () => { menuButton()!.click(); });
  await openMenu(attachment);
  await act(async () => { answers[0]!("blocked"); });
  expect(document.querySelector("[role=group] [role=alert]")).toBeNull();
  await act(async () => { menuButton()!.click(); });
  await act(async () => { answers[1]!("opened"); });
  expect(document.querySelector("[role=group]")).toBeNull();
  act(() => root.unmount());
});

it("offers no Open in default app in a window connected to another computer", async () => {
  (window as { ogb?: unknown }).ogb = { platform: "win32", revealInFolder: vi.fn(async () => "shown"), openFileInApp: vi.fn(async () => "opened") };
  const root = await mount(createElement(Attachment));
  await openMenu(document.getElementById("attachment")!);
  expect(menuButton()?.textContent).toBe("Open in default app");
  act(() => root.unmount());
  document.body.innerHTML = "";
  (window as { ogb?: unknown }).ogb = { platform: "win32", revealInFolder: vi.fn(async () => "shown"), openFileInApp: vi.fn(async () => "opened"), remoteClient: { active: true } };
  const remote = await mount(createElement(Attachment));
  expect(document.querySelector("[role=group]")).toBeNull();
  await openMenu(document.getElementById("attachment")!);
  expect([...document.querySelectorAll("[role=group] button")].some(button => button.textContent === "Open in default app")).toBe(false);
  act(() => remote.unmount());
});

