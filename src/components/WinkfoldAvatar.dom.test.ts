// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it } from "vitest";

import { MausAvatar, type MausAvatarProps } from "./Avatar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Renders, then lets the lazily loaded drawing arrive inside the same act. */
async function render(root: Root, props: MausAvatarProps) {
  await act(async () => {
    root.render(createElement(MausAvatar, props));
    await import("./WinkfoldArt");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("a Winkfold body", () => {
  it("draws the package's avatar at the bot's size, named once, and holds it still when asked", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await render(root, { bodyId: "wf-doodles-side-eye", color: "blue", animated: false, label: "Kiwi", size: 48, kind: "bot" });
    const avatar = host.querySelector<HTMLElement>("[data-winkfold-body='doodles/side-eye']")!;
    expect(avatar.getAttribute("role")).toBe("img");
    expect(avatar.getAttribute("aria-label")).toBe("Kiwi");
    expect(avatar.dataset.avatar).toBe("mascot");
    expect(avatar.style.width).toBe("48px");
    const svg = avatar.querySelector("svg")!;
    expect(svg).not.toBeNull();
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("tabindex")).toBeNull();
    expect(svg.getAttribute("data-wf-motion")).toBe("off");
    act(() => root.unmount());
    host.remove();
  });

  it("is decorative without a label and moves on hover by default", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await render(root, { bodyId: "wf-bauhaus-dizzy", color: "green" });
    const avatar = host.querySelector<HTMLElement>("[data-winkfold-body='bauhaus/dizzy']")!;
    expect(avatar.getAttribute("aria-hidden")).toBe("true");
    expect(avatar.getAttribute("role")).toBeNull();
    expect(avatar.querySelector("svg")?.getAttribute("data-wf-motion")).toBe("hover");
    act(() => root.unmount());
  });
});
