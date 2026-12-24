import { utils } from "xlsx";
import { describe, expect, it } from "vitest";

import { cellBlock, cellName, columnName, inCellBlock } from "./sheet-cells";
import { readSheets } from "./xlsx-sheets";

describe("a spreadsheet cell's name", () => {
  it("counts columns as a spreadsheet does, past Z and past ZZ", () => {
    expect([0, 25, 26, 51, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "AZ", "ZZ", "AAA"]);
  });

  it("is the cell's own, for a table that starts below and right of A1 and has a blank row in it", () => {
    const sheet = utils.sheet_add_aoa(utils.aoa_to_sheet([]), [["Month", "Visitors"], ["May", 1204], [], ["June", 1380]], { origin: "B3" });
    sheet["!ref"] = "B3:C6";
    const book = utils.book_new();
    utils.book_append_sheet(book, sheet, "Visits");
    const [read] = readSheets(book, 100);
    expect(read!.rows).toEqual([["Month", "Visitors"], ["May", "1204"], ["June", "1380"]]);
    expect(cellName(read!, 0, 0)).toBe("B3");
    expect(cellName(read!, 1, 1)).toBe("C4");
    expect(cellName(read!, 2, 1)).toBe("C6");
  });

  it("names a block of cells top left to bottom right, whichever way the selection ran", () => {
    expect(cellBlock(["C6", "B4"])).toBe("B4:C6");
    expect(cellBlock(["C4", "D4", "B6"])).toBe("B4:D6");
    expect(cellBlock(["AA10", "AA10"])).toBe("AA10");
  });

  it("tells which cells a comment's block holds, so its highlight never lands on a twin elsewhere", () => {
    expect(inCellBlock("C5", "C5")).toBe(true);
    expect(inCellBlock("C4", "C5")).toBe(false);
    expect(inCellBlock("C4", "B2:D6")).toBe(true);
    expect(inCellBlock("E4", "B2:D6")).toBe(false);
    expect(inCellBlock(undefined, "B2:D6")).toBe(false);
  });
});
