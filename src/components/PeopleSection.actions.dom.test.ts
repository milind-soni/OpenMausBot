// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PeopleTable, type Person } from "./PeopleSection";

const people: Person[] = [
  { entry: "ada@example.test", role: "admin", isDomain: false, lastSeenAt: null, devices: 2, turns: 12, costUsd: 3.5 },
  { entry: "sam@example.test", role: "member", isDomain: false, lastSeenAt: null, devices: 0, turns: 0, costUsd: null },
];

it.each([
  [0, "Make user", "member"],
  [1, "Make admin", "admin"],
  [1, "Invite link", "link"],
  [0, "Remove", "remove"],
] as const)("routes the action for person %i, %s, only to that person", (index, label, action) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onLink = vi.fn(), onRole = vi.fn(), onRemove = vi.fn();
  try {
    flushSync(() => root.render(createElement(PeopleTable, { people, busy: false, onLink, onRole, onRemove })));
    const trigger = host.querySelectorAll<HTMLButtonElement>('[aria-haspopup="menu"]')[index]!;
    flushSync(() => trigger.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === label);
    expect(item).toBeDefined();
    flushSync(() => item!.click());
    expect(onRole.mock.calls).toEqual(action === "member" || action === "admin" ? [[people[index], action]] : []);
    expect(onLink.mock.calls).toEqual(action === "link" ? [[people[index]]] : []);
    expect(onRemove.mock.calls).toEqual(action === "remove" ? [[people[index]]] : []);
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
