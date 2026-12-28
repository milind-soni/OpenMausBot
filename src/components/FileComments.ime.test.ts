// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { storeDraftPart } from "@/lib/drafts";
import { fileCommentsFor, forgetPointedChips, takePointedChips } from "@/lib/pointed-chips";
import { FileCommentLayer } from "./FileComments";

const SOURCE = "Leave Friday at 9.\nBring the red flashlight.\n";
const DRAFT = {
  kind: "file" as const,
  threadId: "t1",
  path: "/w/plan.md",
  quote: "red flashlight",
  before: "",
  after: "",
  anchor: { kind: "lines" as const, startLine: 2, endLine: 2, start: 29, end: 43 },
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  forgetPointedChips();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function mountWithDraft(onParentKeyDown = vi.fn()) {
  storeDraftPart("omb-file-comment-drafts", "t1\u0000/w/plan.md", { draft: DRAFT, note: "ni" });
  await act(async () => {
    root.render(
      createElement(
        "div",
        { onKeyDown: onParentKeyDown },
        createElement(FileCommentLayer, {
          threadId: "t1",
          path: "/w/plan.md",
          source: SOURCE,
          children: createElement("pre", { "data-commentable": "lines" }, SOURCE),
        }),
      ),
    );
  });
  return { onParentKeyDown, field: host.querySelector<HTMLTextAreaElement>("[data-file-comment-draft] textarea")! };
}

function press(field: HTMLTextAreaElement, init: KeyboardEventInit & { keyCode?: number }) {
  return act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}

describe("FileComments IME composition guard", () => {
  it("ignores Enter while composing and WebKit post-composition keyCode 229", async () => {
    const { field } = await mountWithDraft();

    await press(field, { key: "Enter", isComposing: true });
    expect(host.querySelector("[data-file-comment-draft]")).not.toBeNull();
    expect(fileCommentsFor("t1")).toHaveLength(0);

    await press(field, { key: "Enter", keyCode: 229 });
    expect(host.querySelector("[data-file-comment-draft]")).not.toBeNull();
    expect(fileCommentsFor("t1")).toHaveLength(0);

    await press(field, { key: "Enter", shiftKey: true });
    expect(host.querySelector("[data-file-comment-draft]")).not.toBeNull();
    expect(fileCommentsFor("t1")).toHaveLength(0);

    await press(field, { key: "Enter" });
    expect(host.querySelector("[data-file-comment-draft]")).toBeNull();
    expect(takePointedChips("t1")!.comments).toEqual([
      expect.objectContaining({ path: "/w/plan.md", quote: "red flashlight", note: "ni" }),
    ]);
  });

  it("ignores Escape while composing or at keyCode 229 and stops propagation", async () => {
    const onParentKeyDown = vi.fn();
    const { field } = await mountWithDraft(onParentKeyDown);

    await press(field, { key: "Escape", isComposing: true });
    expect(host.querySelector("[data-file-comment-draft]")).not.toBeNull();
    expect(onParentKeyDown).not.toHaveBeenCalled();

    await press(field, { key: "Escape", keyCode: 229 });
    expect(host.querySelector("[data-file-comment-draft]")).not.toBeNull();
    expect(onParentKeyDown).not.toHaveBeenCalled();

    await press(field, { key: "Escape" });
    expect(host.querySelector("[data-file-comment-draft]")).toBeNull();
  });
});
