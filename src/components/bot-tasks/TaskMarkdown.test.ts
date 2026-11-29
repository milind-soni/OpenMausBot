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
    expect(render('<a id="root" href="#root">x</a>')).toContain('id="user-content-root"');
  });
});
