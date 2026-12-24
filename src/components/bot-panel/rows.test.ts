import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { headerIconButtonCls, NavRow, PageHeader, ShowMoreRow } from "./rows";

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

it("slides the Show more arrow toward the next page on hover and keyboard focus, mirrored in right-to-left", () => {
  const html = renderToStaticMarkup(createElement(ShowMoreRow, { onClick: () => {} }));
  expect(classes(html, "button")).toContain("group");
  const arrow = classes(html, "svg");
  for (const c of ["group-hover:translate-x-0.5", "group-focus-visible:translate-x-0.5", "rtl:group-hover:-translate-x-0.5", "rtl:group-focus-visible:-translate-x-0.5", "motion-reduce:transition-none"]) {
    expect(arrow).toContain(c);
  }
});

it("draws the page header's title tight and its back button as one of the header's icon buttons, pressed fill and touch size included", () => {
  const html = renderToStaticMarkup(createElement(PageHeader, { back: "Activity", title: "Bot settings", onBack: () => {} }));
  expect(classes(html, "h3")).toEqual(expect.arrayContaining(["text-[17px]", "tracking-[-0.01em]"]));
  expect(classes(html, "button")).toEqual(expect.arrayContaining(["-ms-1.5", "text-ink", "active:bg-ink/[0.08]", "touch:size-10", "motion-reduce:transition-none"]));
  expect(classes(html, "button")).not.toContain("text-ink-secondary");
  expect(headerIconButtonCls.split(" ")).toEqual(expect.arrayContaining(["active:bg-ink/[0.08]", "touch:size-10", "duration-[120ms]"]));
});
