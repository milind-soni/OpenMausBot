// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { TurnNarrationRun } from "./TurnNarrationRun";
import { CopyFeedbackIcon } from "./CopyFeedbackIcon";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("smooth micro-transitions", () => {
  it("keeps JumpToLatestButton mounted during exit before unmounting", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(createElement(JumpToLatestButton, { open: true, onClick: () => {} }));
    });
    expect(host.querySelector("button")).not.toBeNull();
    expect(host.querySelector("button")?.className).toContain("animate-pop-in");

    act(() => {
      root.render(createElement(JumpToLatestButton, { open: false, onClick: () => {} }));
    });
    const exiting = host.querySelector("button");
    expect(exiting).not.toBeNull();
    expect(exiting?.className).toContain("animate-pop-out");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.querySelector("button")).toBeNull();
    act(() => root.unmount());
  });

  it("animates TurnNarrationRun accordion open and close", () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => {
      root.render(
        createElement(
          TurnNarrationRun,
          { label: "2 steps" },
          createElement("div", { "data-testid": "step" }, "Read file"),
        ),
      );
    });
    expect(host.querySelector(".narration-accordion")).toBeNull();

    const toggle = host.querySelector("button")!;
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector(".narration-accordion")?.getAttribute("data-open")).toBe("true");
    expect(host.querySelector('[data-testid="step"]')).not.toBeNull();

    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector(".narration-accordion")?.getAttribute("data-open")).toBe("false");

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.querySelector(".narration-accordion")).toBeNull();
    act(() => root.unmount());
  });

  it("morphs CopyFeedbackIcon across idle, copied, and failed states", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    act(() => root.render(createElement(CopyFeedbackIcon, { state: "idle", size: 14 })));
    expect(host.querySelector("svg")).not.toBeNull();
    expect(host.querySelector(".check-in")).toBeNull();

    act(() => root.render(createElement(CopyFeedbackIcon, { state: "copied", size: 14 })));
    expect(host.querySelector(".check-in")).not.toBeNull();

    act(() => root.render(createElement(CopyFeedbackIcon, { state: "failed", size: 14 })));
    expect(host.querySelector(".check-in")).toBeNull();
    expect(host.querySelector(".animate-icon-morph")).not.toBeNull();
    act(() => root.unmount());
  });
});
