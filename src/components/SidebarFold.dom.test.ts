// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SidebarFold } from "./SidebarFold";

it("disables closing rows immediately, reverses rapid toggles and skips motion when requested", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (open: boolean) => flushSync(() => root.render(createElement(SidebarFold, { open, children: "Row" })));
  const motion = { reverse: vi.fn(), cancel: vi.fn(), onfinish: () => {} };
  const animate = vi.fn(() => motion);
  try {
    render(true);
    const box = host.firstElementChild!;
    Object.defineProperties(box, { animate: { value: animate }, offsetHeight: { value: 54 } });
    render(false);
    expect(box.hasAttribute("inert")).toBe(true);
    expect(animate).toHaveBeenCalledExactlyOnceWith(expect.any(Array), expect.objectContaining({ fill: "both" }));
    render(true);
    expect(box.hasAttribute("inert")).toBe(false);
    expect(motion.reverse).toHaveBeenCalledOnce();
    flushSync(() => motion.onfinish());
    expect(host.firstElementChild).toBe(box);
    expect(motion.cancel).toHaveBeenCalledOnce();
    render(false);
    flushSync(() => motion.onfinish());
    expect(host.firstElementChild).toBeNull();

    document.documentElement.dataset.reducedMotion = "true";
    render(true);
    Object.defineProperties(host.firstElementChild!, { animate: { value: animate }, offsetHeight: { value: 54 } });
    render(false);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(host.firstElementChild).toBeNull();
  } finally {
    delete document.documentElement.dataset.reducedMotion;
    flushSync(() => root.unmount());
  }
});
