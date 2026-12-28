import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { canvasPalette } from "./palette";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Rules that set `token` on the sidebar itself, below the root where a theme paints its colours. */
function sidebarTokenRules(token: string): { selector: string; value: string }[] {
  const rules: { selector: string; value: string }[] = [];
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const value = body!.match(new RegExp(`${token}:\\s*([^;]+);`))?.[1]?.trim();
    if (value && selector!.includes("[data-sidebar]")) rules.push({ selector: selector!.trim(), value });
  }
  return rules;
}

describe("a custom theme over Midnight in the chat-tabs frame", () => {
  it("colours the sidebar, rail and tabs band from the frame, which a theme paints on the root", () => {
    const rules = sidebarTokenRules("--color-panel").filter(({ selector }) => selector.includes("data-chat-tabs-frame"));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule.value, rule.selector).toBe("var(--color-frame)");
  });

  it("paints the frame whenever a canvas paints the sidebar", () => {
    const palette = canvasPalette("#21133d", "dark");
    expect(palette.frame).toBe(palette.panel);
  });
});
