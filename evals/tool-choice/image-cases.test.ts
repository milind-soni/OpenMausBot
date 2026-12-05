import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { scoreCase, type ToolChoiceCase } from "./score.ts";

const cases = JSON.parse(readFileSync(join(import.meta.dirname, "image-cases.json"), "utf8")) as ToolChoiceCase[];

describe("the image cases", () => {
  it("are five requests for a picture and five near-misses that must not make one", () => {
    expect(cases.filter((item) => item.tools.includes("generate_image"))).toHaveLength(5);
    expect(cases.filter((item) => item.never?.includes("generate_image"))).toHaveLength(5);
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length);
  });

  it("pass on the right tool and fail on a picture where a chart was asked for", () => {
    const logo = cases.find((item) => item.id === "image-logo")!;
    const chart = cases.find((item) => item.id === "image-not-bar-chart")!;
    expect(scoreCase(logo, ["mcp__agents__generate_image"]).pass).toBe(true);
    expect(scoreCase(logo, ["mcp__agents__show_html"]).pass).toBe(false);
    expect(scoreCase(chart, ["mcp__agents__show_widget"]).pass).toBe(true);
    expect(scoreCase(chart, ["mcp__agents__generate_image"]).pass).toBe(false);
  });
});
