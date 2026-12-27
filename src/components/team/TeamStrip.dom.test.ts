// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { TeamStrip } from "./TeamStrip";

it("takes no room of its own, with or without something to say", () => {
  const line = createElement("div", { role: "status" }, "Your computer is asleep.");
  for (const child of [null, line]) expect(renderToStaticMarkup(createElement(TeamStrip, null, child))).toMatch(/^<div data-team-strip="" class="contents /);
});
