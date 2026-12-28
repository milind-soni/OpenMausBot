import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { NoticeCard } from "./NoticeCard";

it("the update card comes right after the sign-in card, which hides a later sibling in a narrow window", () => {
  expect(readFileSync(new URL("../App.tsx", import.meta.url), "utf8")).toMatch(/<CliLoginCard \/>\s*<LazyCliUpdateCorner \/>/);
});

it("a card in the top corner hides after the sign-in card, in a narrow window only", () => {
  const card = (corner?: "top-end") => renderToStaticMarkup(createElement(NoticeCard, { titleId: "title", icon: () => null, title: "Update", onDismiss: () => {}, corner, children: null }));
  expect(card("top-end")).toContain(" max-md:[[data-notice=cli-login]~&amp;]:hidden ");
  expect(card()).not.toContain("cli-login");
});
