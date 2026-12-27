import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { UsageDial } from "./rail-foot-recipe";

const arc = (html: string) => /stroke-dasharray="([\d.]+) ([\d.]+)"/.exec(html);
const dial = (props: { percent: number; band?: "ok" | "near" | "full" }) => renderToStaticMarkup(createElement(UsageDial, props));

describe("the dial round a button of the rail's foot", () => {
  it("fills clockwise with the share used, coloured by how close it is to the limit", () => {
    const quarter = dial({ percent: 25 });
    const [, drawn, whole] = arc(quarter)!;
    expect(Number(drawn) / Number(whole)).toBeCloseTo(0.25, 2);
    expect(quarter).toContain('data-usage-dial="ok"');
    expect(dial({ percent: 85 })).toContain('data-usage-dial="near"');
    expect(dial({ percent: 100 })).toContain('data-usage-dial="full"');
  });

  it("draws only its track at nothing used, and never more than the whole ring", () => {
    expect(arc(dial({ percent: 0 }))).toBeNull();
    const [, drawn, whole] = arc(dial({ percent: 140 }))!;
    expect(Number(drawn)).toBeCloseTo(Number(whole), 5);
  });

  it("takes the caller's band, for a limit judged by other lines than the plan's", () => {
    expect(dial({ percent: 95, band: "ok" })).toContain('data-usage-dial="ok"');
    expect(dial({ percent: 12, band: "full" })).toContain('data-usage-dial="full"');
  });
});
