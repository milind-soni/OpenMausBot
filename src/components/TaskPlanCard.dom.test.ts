// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { TaskPlanView } from "./TaskPlanCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { document.body.innerHTML = ""; });

it("opens a finished plan from its one line, and retries from its foot", async () => {
  setLocale("en");
  const host = document.createElement("div"); document.body.append(host);
  const onRetry = vi.fn();
  const steps = ["One", "Two"].map((text) => ({ text, state: "completed" as const }));
  const root = createRoot(host);
  await act(async () => { root.render(createElement(TaskPlanView, { title: "Scout's plan", card: { state: "completed", steps, done: 2, total: 2, progress: "determinate" }, foot: { words: "You stopped this.", onRetry } })); });
  const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const list = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect([toggle.getAttribute("aria-expanded"), list.hidden]).toEqual(["false", true]);
  await act(async () => { toggle.click(); });
  expect([toggle.getAttribute("aria-expanded"), list.hidden]).toEqual(["true", false]);
  expect(list.textContent).toContain("2 of 2 steps completed");
  const retry = [...host.querySelectorAll("button")].filter((button) => button.textContent?.includes("Retry"));
  expect(retry).toHaveLength(1);
  expect(list.contains(retry[0]!)).toBe(false);
  await act(async () => { retry[0]!.click(); });
  expect(onRetry).toHaveBeenCalledOnce();
  await act(async () => { root.unmount(); });
});
