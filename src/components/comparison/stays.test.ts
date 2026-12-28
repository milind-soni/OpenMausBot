import { describe, expect, it } from "vitest";
import { columns, compare, importQuotes, money, revisedTable, type Quote } from "./stays";
import { describe as summary, reviewText } from "./view";

const a: Quote = { stay: "Oaks", base: "130", fees: "20.01", quoted: "150.01", source: "Photo 1 private", currency: "EUR", guests: "3", arrival: "2028-02-28", departure: "2028-03-02" };
const b = { ...a, stay: "Birch", base: "125", fees: "30", quoted: "", source: "Photo 2 private" };
const table = revisedTable([a, b], "Reviewed quote");

describe("stay review", () => {
  it("imports Markdown with or without outer pipes and reopens a revised draft without copying source notes", () => {
    expect(table).toContain(columns);
    expect(table).not.toContain("private");
    for (const text of [table, table.replace(/^\||\|$/gm, ""), "Quotes\n\n" + table + "\n\nRates change"]) {
      const input = importQuotes(text)!;
      expect(input.kind).toBe("imported");
      expect(input.quotes[0]).toEqual({ ...a, source: "Reviewed quote 1" });
      expect(compare(input.quotes, true)).toMatchObject({ ok: true, saving: 499, splitRemainder: 1 });
    }
  });
  it("never ranks a truncated row or silently keeps one of multiple tables", () => {
    for (const text of [table + "\n| Extra | x |", table + "\n\n" + table, table.replace("| 130 |", "| 1 | 2 |"), table.replace("EUR", "EU\u202eR")]) {
      expect(importQuotes(text)?.kind).toBe("unreadable");
    }
    expect(importQuotes("Let's stay in touch")).toBeUndefined();
  });
  it("takes only the validated summary when sharing from the message menu", () => {
    expect(reviewText(table)).toContain("Oaks · EUR 150.01");
    expect(reviewText(table)).not.toContain("Reviewed quote");
    expect(reviewText(table.replace("20.01", "?"))).toBe("");
    expect(reviewText(table + "\n\n| one more |")).toBe("");
    expect(reviewText("Hello")).toBe("Hello");
  });
  it("a corrected fee changes the winner and a tie has no saving", () => {
    expect(compare([a, b], true)).toMatchObject({ winners: [{ name: "Oaks" }] });
    expect(compare([a, { ...b, fees: "15,25" }], true)).toMatchObject({ winners: [{ name: "Birch" }] });
    const tie = compare([a, { ...b, fees: "25.01" }], true);
    expect(tie).toMatchObject({ saving: 0, winners: [{ name: "Oaks" }, { name: "Birch" }] });
    expect(summary(tie).summary).not.toContain("Save");
  });
  it("preserves exact minor units and shows who pays a cent more", () => {
    const result = summary(compare([a, b], true));
    expect(result.subtitle).toBe("1 × EUR 50.01 and 2 × EUR 50");
    expect(result.summary).toContain("Save EUR 4.99");
    expect(result.summary).not.toContain("private");
    expect(money("JPY", 12500)).toBe("JPY 12,500");
    expect(money("BHD", 5001)).toBe("BHD 5.001");
  });
  it.each([
    [{ arrival: "2027-02-29" }, "date"], [{ departure: a.arrival }, "date"], [{ currency: "USD" }, "conflict"],
    [{ guests: "4" }, "conflict"], [{ departure: "2028-03-03" }, "conflict"], [{ guests: "0" }, "people"],
    [{ quoted: "112" }, "mismatch"], [{ fees: "" }, "cost"], [{ fees: "-1" }, "cost"], [{ base: "1,000" }, "cost"],
    [{ fees: "1e3" }, "cost"], [{ currency: "XYZ" }, "code"], [{ stay: "oaks" }, "repeat"], [{ source: "" }, "evidence"],
  ] as const)("blocks an invalid or incompatible quote %o", (patch, issue) => {
    const result = compare([a, { ...b, ...patch }], true);
    expect(result).toEqual({ ok: false, index: 1, issue });
    expect(summary(result).summary).toBe("");
  });
});
