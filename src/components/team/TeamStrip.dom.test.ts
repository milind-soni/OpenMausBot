// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { TeamStrip } from "./TeamStrip";

const line = (text: string) => createElement("div", { role: "status", key: text }, text);

it("draws nothing of its own, and keeps every line after the first off the screen", () => {
  expect(renderToStaticMarkup(createElement(TeamStrip, null, null))).toMatch(/^<div data-team-strip="" class="contents [^"]*"><\/div>$/);
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(TeamStrip, null, [line("Your computer is asleep."), line("You're offline.")]));
  const strip = host.firstElementChild!;
  expect(strip.className).toContain("[&>[role=status]~[role=status]]:hidden");
  expect([...strip.querySelectorAll(":scope > [role=status] ~ [role=status]")].map((hidden) => hidden.textContent)).toEqual(["You're offline."]);
});
