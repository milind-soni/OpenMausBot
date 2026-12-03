// @vitest-environment happy-dom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it } from "vitest";
import { setArchivedThreadsStart } from "@/lib/sidebar-preferences";
import { ArchivedThreadGroup } from "./SidebarThreadRow";

describe("Archived chats section", () => {
  let root: Root | undefined;
  let container: HTMLDivElement;

  afterEach(() => {
    root?.unmount();
    root = undefined;
    container?.remove();
    setArchivedThreadsStart("collapsed");
  });

  const show = () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(createElement(ArchivedThreadGroup, {
      tasks: [{ threadId: "old", title: "Old notes" }],
      renderThread: (task: unknown) => createElement("span", { "data-archived-row": "" }, (task as { title: string }).title),
    })));
  };

  it("starts closed, and opens when its heading is pressed", () => {
    show();
    const heading = container.querySelector("button");
    expect(heading?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-archived-row]")).toBeNull();
    flushSync(() => heading?.click());
    expect(heading?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-archived-row]")?.textContent).toBe("Old notes");
  });

  it("starts open when that is the saved choice", () => {
    setArchivedThreadsStart("expanded");
    show();
    expect(container.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-archived-row]")?.textContent).toBe("Old notes");
  });
});
