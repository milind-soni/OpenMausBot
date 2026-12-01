import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { UsageDial } from "./SidebarShortcuts";

const arc = (html: string) => /stroke-dasharray="([\d.]+) ([\d.]+)"/.exec(html);

describe("the Plan & billing button's dial", () => {
  it("fills clockwise with the plan's use, coloured by how close it is to the limit", () => {
    const quarter = renderToStaticMarkup(createElement(UsageDial, { percent: 25 }));
    const [, drawn, whole] = arc(quarter)!;
    expect(Number(drawn) / Number(whole)).toBeCloseTo(0.25, 2);
    expect(quarter).toContain('data-usage-dial="ok"');
    expect(renderToStaticMarkup(createElement(UsageDial, { percent: 85 }))).toContain('data-usage-dial="near"');
    expect(renderToStaticMarkup(createElement(UsageDial, { percent: 100 }))).toContain('data-usage-dial="full"');
  });

  it("draws only its track at nothing used, and never more than the whole ring", () => {
    expect(arc(renderToStaticMarkup(createElement(UsageDial, { percent: 0 })))).toBeNull();
    const [, drawn, whole] = arc(renderToStaticMarkup(createElement(UsageDial, { percent: 140 })))!;
    expect(Number(drawn)).toBeCloseTo(Number(whole), 5);
  });
});
