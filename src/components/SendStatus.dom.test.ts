// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { SendStatus } from "./SendStatus";

it("shows sending only after ten seconds and clears it on receipt or failure", () => {
  vi.useFakeTimers();
  const div = document.createElement("div");
  const root = createRoot(div);
  const at = Date.now();
  const render = (id: string) => flushSync(() => root.render(createElement(SendStatus, { message: { id, sendId: "one", at } })));
  try {
    render("optimistic-one");
    flushSync(() => vi.advanceTimersByTime(9_999));
    expect(div.textContent).toBe("");
    flushSync(() => vi.advanceTimersByTime(1));
    expect(div.querySelector('[role="status"]')?.textContent).toBe(t("direct.sending"));
    render("server-id");
    expect(div.textContent).toBe("");
    render("optimistic-unsent-one");
    expect(div.textContent).toBe("");
    render("optimistic-one");
    expect(div.textContent).toBe(t("direct.sending"));
  } finally {
    root.unmount();
    vi.useRealTimers();
  }
});
