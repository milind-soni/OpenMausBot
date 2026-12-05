import { describe, expect, it } from "vitest";
import { utils, write } from "xlsx";
import { assertOfficeZipFits, clampSheetRange, SHEET_MAX_CELLS, SHEET_MAX_COLUMNS, zipExpandedSize } from "./office-limits";

function workbook(rows: number): Uint8Array {
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet(Array.from({ length: rows }, (_, index) => [index, "x".repeat(200)])), "One");
  return new Uint8Array(write(book, { type: "array", bookType: "xlsx", compression: true }) as ArrayBuffer);
}

describe("office zip limits", () => {
  it("reads the unpacked size a zip declares", () => {
    const bytes = workbook(2000);
    const size = zipExpandedSize(bytes)!;
    expect(size).toBeGreaterThan(400_000);
    expect(size).toBeGreaterThan(bytes.length * 5);
  });

  it("refuses a small file that would unpack past the limit, and a file that is not a zip", () => {
    const bytes = workbook(2000);
    expect(() => assertOfficeZipFits(bytes, 100_000)).toThrow("size");
    expect(() => assertOfficeZipFits(bytes)).not.toThrow();
    expect(() => assertOfficeZipFits(new TextEncoder().encode("not a zip at all, just text"))).toThrow("format");
  });
});

describe("clampSheetRange", () => {
  it("cuts a sparse sheet that declares every column down to the column and cell caps", () => {
    const { range, columnsCut, rowsCut } = clampSheetRange({ s: { r: 0, c: 0 }, e: { r: 19_999, c: 16_383 } }, 20_001);
    expect(range.e.c - range.s.c + 1).toBe(SHEET_MAX_COLUMNS);
    expect((range.e.r - range.s.r + 1) * (range.e.c - range.s.c + 1)).toBeLessThanOrEqual(SHEET_MAX_CELLS);
    expect(columnsCut).toBe(true);
    expect(rowsCut).toBe(true);
  });

  it("leaves a small sheet whole", () => {
    expect(clampSheetRange({ s: { r: 0, c: 0 }, e: { r: 9, c: 4 } }, 201)).toEqual({ range: { s: { r: 0, c: 0 }, e: { r: 9, c: 4 } }, columnsCut: false, rowsCut: false });
  });
});
