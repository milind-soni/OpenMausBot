import { afterEach, describe, expect, it, vi } from "vitest";
import { paintResult, resultCard, resultWords, wrapResult } from "./result-card";

import { priceRow } from "./result-art";

it("aligns prices without treating dates, notes or missing totals as amounts", () => {
  expect(priceRow("Casa Azul · ₹15,000")).toEqual({ name: "Casa Azul", amount: "₹15,000" });
  expect(priceRow("Camp · USD 24")).toEqual({ name: "Camp", amount: "USD 24" });
  expect(priceRow("Camp · USD 24 total")).toBeUndefined();
  expect(priceRow("Goa · 2 nights")).toBeUndefined();
  expect(priceRow("Camp · —")).toBeUndefined();
});

describe("result exports", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("only includes the chosen words and strips hidden links, identifiers and local paths", () => {
    const card = resultCard("## **Winner**\n[Stay](https://example.org/?id=24)\n<!--hidden-->\n/Users/private/a.pdf reader@example.com token=123\n<attached-image path=\"/tmp/a\" />");
    expect(card.title).toBe("Winner");
    expect(resultWords({ ...card, signed: false })).toBe("Winner\n\nStay\n…");
  });
  it("keeps quoted conversations and code blocks out of a result", () => {
    const card = resultCard("Done\n> hidden quote\n~~~js\nprivate code\n~~~\nNext step");
    expect(card.body).toBe("Next step");
  });
  it("leaves out filenames, private paths, inline code and thread identifiers", () => {
    const card = resultCard("Pick B\n[private.pdf](https://example.com)\n../notes/letter\nThread ID abc42\n`private-value`\n![private photo](file:///photo)\nTotal ₹3,000");
    expect(card.body).toBe("…\n…\n…\nTotal ₹3,000");
  });
  it("keeps the evidence on separate lines", () => {
    expect(resultWords(resultCard("Goa\n| Stay | Price |\n| --- | --- |\n| Casa | ₹15,000 |"))).toBe("Goa\n\nStay  ·  Price\nCasa  ·  ₹15,000\n\nMausBot");
  });
  it("wraps long words without splitting emoji and keeps explicit breaks", () => {
    expect(wrapResult("hello there\n👍🏾👍🏾👍🏾", (part) => part.length <= 5)).toEqual(["hello", "there", "👍🏾", "👍🏾", "👍🏾"]);
  });
  it("refuses to silently truncate or reuse a stale image", () => {
    vi.stubGlobal("Path2D", class {});
    const fillText = vi.fn();
    const canvas = { getContext: () => ({ fillText, fill: vi.fn(), scale: vi.fn(), createLinearGradient: () => ({ addColorStop: vi.fn() }), fillRect: vi.fn(), measureText: (s: string) => ({ width: s.length * 10 }) }) } as unknown as HTMLCanvasElement;
    expect(paintResult(canvas, resultCard(" "))).toBe("empty");
    expect(paintResult(canvas, resultCard("line\n".repeat(90)))).toBe("long");
    expect(paintResult(canvas, resultCard("Long text. ".repeat(120)))).toBe("long");
    expect(paintResult(canvas, { title: "", body: "x".repeat(1210), signed: false })).toBe("long");
    expect(fillText).not.toHaveBeenCalled();
    expect(paintResult(canvas, { ...resultCard("Goa\nFour people"), signed: false })).toBe("ready");
    expect(fillText.mock.calls.map(([words]) => words)).toEqual(["Goa", "Four people"]);
  });
});
