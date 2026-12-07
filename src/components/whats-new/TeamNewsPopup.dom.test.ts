// @vitest-environment happy-dom
// New in Team mode: a member's three slides and an admin's four, Next and Back, the arrow keys, and every way out ending it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { teamNewsSlides } from "@/lib/team-news";
import { TeamNewsPopup } from "./TeamNewsPopup";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => { setLocale("en"); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (admin: boolean, onDone = vi.fn()) => { act(() => root.render(createElement(TeamNewsPopup, { slides: teamNewsSlides(admin), onDone }))); return onDone; };
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => one.textContent?.trim() === label || one.getAttribute("aria-label") === label);
const title = () => host.querySelector("h2")?.textContent;
const key = (name: string) => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });

it("gives a member three slides and the team's Owner and Admins a fourth, about the office network", () => {
  expect(teamNewsSlides(false)).toEqual(["ownApps", "ownClaude", "departments"]);
  expect(teamNewsSlides(true)).toEqual(["ownApps", "ownClaude", "departments", "officeNetwork"]);
});

it("walks its slides with Next, Back and the arrow keys, with a picture on each, and ends with Got it", () => {
  const done = render(true);
  expect(host.textContent).toContain("New in Team mode");
  expect(title()).toBe("Apps you connect are yours");
  expect(host.querySelector('[data-team-news-picture="ownApps"] img')?.getAttribute("alt")).toBe("Connecting Linear, with Just me and Everyone to choose from");
  expect(button("Got it"), "Got it only on the last slide").toBeUndefined();
  act(() => button("Next")!.click());
  expect(title()).toBe("Your Claude plan, your limits");
  expect(host.querySelector('[data-team-news-picture="ownClaude"]')?.textContent).toContain("Signed in as you");
  key("ArrowRight");
  expect(title()).toBe("Departments work together through their Chiefs");
  key("ArrowLeft");
  expect(title()).toBe("Your Claude plan, your limits");
  act(() => button("Slide 4 of 4")!.click());
  expect(title()).toBe("Reach tools inside your office");
  expect(button("Next")).toBeUndefined();
  act(() => button("Got it")!.click());
  expect(done).toHaveBeenCalledTimes(1);
});

it("ends on ×, Escape and a click outside", () => {
  const closed = render(false);
  act(() => button("Close")!.click());
  key("Escape");
  act(() => { host.querySelector<HTMLElement>(".ui-scrim")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  expect(closed).toHaveBeenCalledTimes(3);
});
