import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NavRow } from "./rows";

const classes = (html: string, tag: string) => [...html.matchAll(new RegExp(`<${tag}[^>]*? class="([^"]*)"`, "g"))][0]?.[1].split(" ") ?? [];

it("keeps room for the title on a phone and gives a long value the room the title leaves", () => {
  const html = renderToStaticMarkup(createElement(NavRow, { title: "Apps it can use", value: "google-calendar, gmail, notion, slack, linear, github", onClick: () => {} }));
  expect(classes(html, "div")).toEqual(expect.arrayContaining(["min-w-[30%]", "flex-1"]));
  expect(classes(html, "span")).toContain("max-w-[65%]");
  expect(classes(html, "span")).toContain("min-w-0");
  expect(classes(html, "span")).not.toContain("shrink-0");
});

it("puts the ellipsis on the value text itself, so it also shows in Firefox, and shows a cut-off value in full on hover", () => {
  const html = renderToStaticMarkup(createElement(NavRow, { title: "Apps it can use", value: "google-calendar, gmail, notion, slack, linear, github", onClick: () => {} }));
  expect(html).toMatch(/<span class="truncate" title="google-calendar, gmail, notion, slack, linear, github">google-calendar, gmail, notion, slack, linear, github<\/span>/);
});

