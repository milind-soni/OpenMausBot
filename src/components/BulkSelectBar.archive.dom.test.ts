// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BulkSelectBar } from "./BulkSelectBar";

vi.mock("@/state/store", () => ({ api: vi.fn() }));

const rows = [
  { threadId: "a", title: "Old chat" },
  { threadId: "b", title: "Other chat" },
];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe("bulk archive", () => {
  it("archives every selected thread, clears the selection and says how many went", async () => {
    const onArchive = vi.fn();
    const onChange = vi.fn();
    await act(async () => root.render(createElement(BulkSelectBar, {
      rows, selected: new Set(["a", "b"]), freshConversation: false, onChange, onDelete: vi.fn(), onArchive,
    })));
    const archive = [...host.querySelectorAll("button")].find((button) => button.textContent === "Archive 2")!;
    expect(archive.disabled).toBe(false);
    await act(async () => archive.click());
    expect(onArchive).toHaveBeenCalledWith(["a", "b"]);
    expect([...onChange.mock.calls[0]![0]]).toEqual([]);
    expect(host.textContent).toContain("Archived: 2.");
  });

  it("is offered only where the list can archive, and disabled with nothing selected", async () => {
    await act(async () => root.render(createElement(BulkSelectBar, {
      rows, selected: new Set<string>(), freshConversation: false, onChange: vi.fn(), onDelete: vi.fn(),
    })));
    expect(host.textContent).not.toContain("Archive");
    await act(async () => root.render(createElement(BulkSelectBar, {
      rows, selected: new Set<string>(), freshConversation: false, onChange: vi.fn(), onDelete: vi.fn(), onArchive: vi.fn(),
    })));
    expect([...host.querySelectorAll("button")].find((button) => button.textContent === "Archive 0")!.disabled).toBe(true);
  });
});
