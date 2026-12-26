// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ChatMarkdown } from "./ChatMarkdown";

const render = (text: string) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
  return host;
};

it("keeps the spacing between paragraphs inside a blockquote", () => {
  const quote = render("> first\n>\n> second").querySelector("blockquote")!;
  expect(quote.querySelectorAll(":scope > p")).toHaveLength(2);
  expect(quote.className).toContain("[&>:where(:not(:first-child))]:mt-2");
});

it("spaces the blockquote's paragraphs the way the chat wrapper does", () => {
  const wrapper = render("a\n\n> quoted").querySelector("[data-look=bot-text]")!;
  const chatWrapper = render("a").querySelector("[data-look=bot-text]")!;
  const quoteClass = render("a\n\n> quoted").querySelector("blockquote")!.className;
  // The quote carries the same child-spacing variant the wrapper uses for its direct blocks.
  expect(chatWrapper.className).toContain("[&>:where(:not(:first-child))]:mt-2");
  expect(quoteClass).toContain("[&>:where(:not(:first-child))]:mt-2");
  expect(wrapper.querySelector("blockquote > p")).toBeTruthy();
});
