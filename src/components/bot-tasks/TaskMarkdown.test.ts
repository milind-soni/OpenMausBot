import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { TaskMarkdown } from "./TaskMarkdown";

const render = (text: string) => renderToStaticMarkup(createElement(TaskMarkdown, { text }));

describe("TaskMarkdown", () => {
  it("links footnote references and back references to ids that exist", () => {
    const html = render("Text[^1]\n\n[^1]: Note");
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
    const targets = [...html.matchAll(/ href="#([^"]+)"/g)].map((match) => match[1]);
    expect(targets).toHaveLength(2);
    for (const target of targets) expect(ids).toContain(target);
    expect(html).toContain('aria-label="Back to reference 1"');
    expect(html).toMatch(/aria-describedby="([^"]+)"[\s\S]*<h2 id="\1" class="sr-only">/);
  });

  it("keeps an ordered list's start number", () => {
    expect(render("3. three\n4. four")).toMatch(/<ol [^>]*start="3"/);
    expect(render("1. one")).not.toContain("start=");
  });

  it("still prefixes ids from raw HTML so they cannot clobber the page", () => {
    expect(render('<a id="root" href="#root">x</a>')).toMatch(/ id="user-content-[\w-]+-root"/);
  });

  it("keeps footnote links inside their own comment when two comments use the same label", () => {
    const one = createElement(TaskMarkdown, { text: "First[^1]\n\n[^1]: One" });
    const two = createElement(TaskMarkdown, { text: "Second[^1]\n\n[^1]: Two" });
    const html = renderToStaticMarkup(createElement("div", null, one, two));
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]!);
    expect(new Set(ids).size).toBe(ids.length);
    const [first, second] = html.split("Second");
    for (const part of [first!, `Second${second!}`]) {
      const own = [...part.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
      const targets = [...part.matchAll(/ href="#([^"]+)"/g)].map((match) => match[1]);
      expect(targets).toHaveLength(2);
      for (const target of targets) expect(own).toContain(target);
      const described = part.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(own).toContain(described);
    }
  });
});
