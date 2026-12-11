import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { accentInk, applyBrand, bootstrapBrand, brand, brandVars, DEFAULT_BRAND, iconType, luminance, PRODUCT_NAME, productName } from "./brand";

describe("brand", () => {
  it("derives readable ink for light and dark accents", () => {
    expect(accentInk("#1D4ED8")).toBe("#ffffff");
    expect(accentInk("#C2510A")).toBe("#ffffff");
    expect(accentInk("#1084fe")).toBe("#111111");
    expect(accentInk("#ffd400")).toBe("#111111");
    expect(accentInk("#ffffff")).toBe("#111111");
    expect(accentInk("#000000")).toBe("#ffffff");
    expect(luminance("#ffffff")).toBeCloseTo(1, 5);
    expect(luminance("#000000")).toBe(0);
  });

  it("derives every accent role for its mode and grounds, or none when there is no accent", () => {
    expect(brandVars({ name: "X" })).toEqual({});
    expect(brandVars({ name: "X", accent: "not-a-colour" })).toEqual({});
    const ratio = (a: string, b: string) => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high + 0.05) / (low + 0.05);
    };
    for (const [mode, grounds] of [["light", ["#ffffff", "#f4f4f4", "#e5e5e5"]], ["dark", ["#121212", "#1f1f1f", "#343434", "#404040"]]] as const) {
      const vars = brandVars({ name: "X", accent: "#ffcc00" }, mode, grounds);
      expect(vars["--color-accent"]).toBe("#ffcc00");
      expect(vars["--color-accent-ink"]).toBe("#111111");
      for (const ground of grounds) {
        expect(ratio(vars["--color-accent-text"], ground)).toBeGreaterThanOrEqual(4.5);
        expect(ratio(vars["--color-focus"], ground)).toBeGreaterThanOrEqual(3);
        expect(ratio(vars["--color-accent-border"], ground)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("keeps the default brand when the server is old, slow, or refuses", async () => {
    applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
    const notFound = async () => new Response("nope", { status: 404 });
    expect((await bootstrapBrand(notFound)).brand).toEqual(DEFAULT_BRAND);
    const garbage = async () => new Response(JSON.stringify({ hello: 1 }), { status: 200 });
    expect((await bootstrapBrand(garbage)).brand).toEqual(DEFAULT_BRAND);
    const hangs = (_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    expect((await bootstrapBrand(hangs, 20)).brand).toEqual(DEFAULT_BRAND);
    expect(brand()).toEqual(DEFAULT_BRAND);
  });

  it("names the product MausBot, or a white-label brand file by its own name", () => {
    applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
    expect(productName()).toBe("MausBot");
    expect(brand().name).toBe("OpenMausBot");
    applyBrand({ brand: { name: "Acme Bots" }, source: "file", file: "/data/brand.json" });
    expect(productName()).toBe("Acme Bots");
    applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
  });

  it("applies a served brand without a DOM", async () => {
    const served = async () =>
      new Response(JSON.stringify({ brand: { name: "Reliable Platform", accent: "#1D4ED8" }, source: "file", file: "/data/brand.json" }), { status: 200 });
    const status = await bootstrapBrand(served);
    expect(status.source).toBe("file");
    expect(brand().name).toBe("Reliable Platform");
    applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" });
  });
});

describe("the tab icon", () => {
  it("declares the type a data URI carries and nothing for a URL", () => {
    expect(iconType("data:image/png;base64,AAAA")).toBe("image/png");
    expect(iconType("data:image/svg+xml;base64,AAAA")).toBe("image/svg+xml");
    expect(iconType("https://agentada.cc/icon.png")).toBe("");
  });
});

// The title shows before /api/brand answers, and stays if that request fails.
it.each(["index.html", "rail.html"])("%s starts with the product's name as its title", (page) => {
  const html = readFileSync(new URL(`../../${page}`, import.meta.url), "utf8");
  expect(html).toContain(`<title>${PRODUCT_NAME}</title>`);
});
