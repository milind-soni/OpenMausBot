import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { APP_THEME_VARIABLES, resolveThemeVariables, STOCK_SKIN_TOKENS } from "./theme-variables.ts";

const STYLES = readFileSync(new URL("../../src/styles.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function block(selector: string): string {
  const start = STYLES.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return STYLES.slice(start, STYLES.indexOf("\n}", start));
}

function token(css: string, name: string): string | undefined {
  const found = new RegExp(`\\n\\s*${name}:\\s*([^;]+);`).exec(css)?.[1];
  return found?.replace(/\s+/g, " ").trim();
}

describe("the stock skins a page check draws with", () => {
  it("are Midnight and Daylight as styles.css defines them, falling back to the base theme", () => {
    const base = block("@theme");
    for (const [scheme, skin] of [["dark", "midnight"], ["light", "daylight"]] as const) {
      const css = block(`[data-skin="${skin}"]`);
      for (const [name, value] of Object.entries(STOCK_SKIN_TOKENS[scheme])) {
        expect(token(css, name) ?? token(base, name), `${skin} ${name}`).toBe(value);
      }
    }
  });

  it("fill every colour and font variable a page is told about", () => {
    const variables = resolveThemeVariables((name) => (STOCK_SKIN_TOKENS.dark as Record<string, string>)[name] ?? "");
    expect(Object.keys(variables)).toHaveLength(APP_THEME_VARIABLES.length);
    expect(variables["--color-text-info"]).toBe("#7fc0ff");
    expect(variables["--font-sans"]).toContain("Geist Variable");
  });
});
