import type { KeyboardEvent } from "react";

export function moveTab(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
  const { key, currentTarget } = event;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  const tabs = [...currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not([disabled])')];
  const index = tabs.findIndex((tab) => tab === event.target);
  if (index < 0) return;
  event.preventDefault();
  const forward = (key === "ArrowRight") !== (getComputedStyle(currentTarget).direction === "rtl");
  const next = key === "Home" ? 0 : key === "End" ? tabs.length - 1 : (index + (forward ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
  if (next !== index) tabs[next]?.click();
}
