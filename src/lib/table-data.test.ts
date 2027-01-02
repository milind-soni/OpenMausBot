import { describe, expect, it } from "vitest";
import { isTableAmount, parseTableFile, tableCsv, tableDelimiter, tableRowOrder } from "./table-data";

describe("table data", () => {
  it("parses quoted CSV, embedded newlines, escaped quotes, BOM, CRLF and leading zeroes", () => {
    expect(parseTableFile('\uFEFFID,Notes\r\n001,"line one\nline two, ""quoted"""\r\n', ",")).toEqual({ headers: ["ID", "Notes"], rows: [["001", 'line one\nline two, "quoted"']] });
    expect(parseTableFile("name\tvalue\nA\t0002", "\t").rows).toEqual([["A", "0002"]]);
  });
  it("does not silently lose malformed or excessive data", () => {
    expect(() => parseTableFile('a,b\n"unclosed,b', ",")).toThrow("format");
    expect(() => parseTableFile("a,b\n1,2,3", ",")).toThrow("columns");
    expect(() => parseTableFile("a,b\n1", ",")).toThrow("columns");
    expect(() => parseTableFile("a\0", ",")).toThrow("format");
    expect(() => parseTableFile(Array(201).fill("column").join(","), ",")).toThrow("size");
    expect(() => parseTableFile("a\n" + "row\n".repeat(100_001), ",")).toThrow("size");
  });
  it("handles empty and header-only files", () => {
    expect(parseTableFile("", ",")).toEqual({ headers: [], rows: [] });
    expect(parseTableFile("A,B\n", ",")).toEqual({ headers: ["A", "B"], rows: [] });
  });
  it("searches all rows, sorts numerically, keeps empty cells last and resets to source order", () => {
    const rows = [["A", "10"], ["B", "2"], ["C", ""], ["D", "-1"], ["E", "2"]];
    expect(tableRowOrder(rows, "", { column: 1, descending: false })).toEqual([3, 1, 4, 0, 2]);
    expect(tableRowOrder(rows, "", { column: 1, descending: true })).toEqual([0, 1, 4, 3, 2]);
    expect(tableRowOrder(rows, " b ", null)).toEqual([1]);
    expect(tableRowOrder(rows, "", null)).toEqual([0, 1, 2, 3, 4]);
  });
  it("sorts prices, grouped thousands and percentages by their value", () => {
    const sorted = (cells: string[], descending = false) => tableRowOrder(cells.map((cell) => [cell]), "", { column: 0, descending }).map((index) => cells[index]);
    expect(sorted(["$1,200", "$900", "$15", "$2,500.50"])).toEqual(["$15", "$900", "$1,200", "$2,500.50"]);
    expect(sorted(["1,200", "900", "", "15"], true)).toEqual(["1,200", "900", "15", ""]);
    expect(sorted(["3%", "-5%", "-10%", "0.5%"])).toEqual(["-10%", "-5%", "0.5%", "3%"]);
    expect(sorted(["Item 10", "Item 2"])).toEqual(["Item 2", "Item 10"]);
    // European marks, accounting brackets and the typographic minus.
    expect(sorted(["900,00 €", "1.234,56 €", "-7,90 €", "3,5 €"])).toEqual(["-7,90 €", "3,5 €", "900,00 €", "1.234,56 €"]);
    expect(sorted(["12%", "3,45%", "3,5%"])).toEqual(["3,45%", "3,5%", "12%"]);
    expect(sorted(["$300", "($500)", "$1,200", "($20)", "\u22125"])).toEqual(["($500)", "($20)", "\u22125", "$300", "$1,200"]);
  });
  it("sorts accounting losses even without a positive price in the column", () => {
    const sort = (values: string[], descending = false) =>
      tableRowOrder(values.map((value) => [value]), "", { column: 0, descending }).map((index) => values[index]);
    expect(sort(["($20)", "($500)", "($1,200)", "N/A"])).toEqual(["($1,200)", "($500)", "($20)", "N/A"]);
    expect(sort(["(90,50 €)", "(7,50 €)", "0"], true)).toEqual(["0", "(7,50 €)", "(90,50 €)"]);
    expect(sort(["(3%)", "(20%)"])).toEqual(["(20%)", "(3%)"]);
  });

  it("keeps bare list labels in text order beside parenthesized losses", () => {
    const rows = [["(1)"], ["(2)"], ["($20)"]];
    expect(tableRowOrder(rows, "", { column: 0, descending: false })).toEqual([2, 0, 1]);
    expect(tableRowOrder(rows, "", { column: 0, descending: true })).toEqual([1, 0, 2]);
    expect(tableRowOrder([["(20%)"], ["(2)"], ["(1)"]], "", { column: 0, descending: false })).toEqual([2, 1, 0]);
  });

  it("keeps a cell without a value last beside prices, in both directions", () => {
    const cells = ["$900", "N/A", "$1,200", ""];
    const sorted = (descending: boolean) => tableRowOrder(cells.map((cell) => [cell]), "", { column: 0, descending }).map((index) => cells[index]);
    expect(sorted(false)).toEqual(["$900", "$1,200", "N/A", ""]);
    expect(sorted(true)).toEqual(["$1,200", "$900", "N/A", ""]);
  });
  it("sorts a column as text when one of its cells with a digit is not a quantity", () => {
    const sorted = (cells: string[]) => tableRowOrder(cells.map((cell) => [cell]), "", { column: 0, descending: false }).map((index) => cells[index]);
    expect(sorted(["2026-11-08", "$5", "2025-01-30"])).toEqual(["$5", "2025-01-30", "2026-11-08"]);
    expect(sorted(["$20", "$10-15", "$25-30"])).toEqual(["$10-15", "$20", "$25-30"]);
    expect(sorted(["(10)", "(2)", "(1)"])).toEqual(["(1)", "(2)", "(10)"]);
    // A search that hides that cell does not change the order of the others.
    expect(tableRowOrder([["x", "$1,200"], ["x", "$900"], ["y", "$10 each"]], "x", { column: 1, descending: false })).toEqual([0, 1]);
  });
  it("orders a column of prices and text the same way whatever order its rows came in", () => {
    const rows = [["$900"], ["$1,200"], ["$10 each"], ["N/A"]];
    const sorted = (cells: string[][]) => tableRowOrder(cells, "", { column: 0, descending: false }).map((index) => cells[index]![0]);
    for (const [a, b, c, d] of [[0, 1, 2, 3], [2, 1, 0, 3], [1, 2, 3, 0], [3, 0, 2, 1]]) {
      expect(sorted([rows[a!]!, rows[b!]!, rows[c!]!, rows[d!]!])).toEqual(["$1,200", "$10 each", "$900", "N/A"]);
    }
    expect(sorted([["10"], ["2b"], ["3"], ["2"]])).toEqual(["2", "2b", "3", "10"]);
  });
  it("exports all results with quoting and spreadsheet formula escaping", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [String(i), i === 1999 ? '=HYPERLINK("bad")' : "A,B"]);
    const exported = parseTableFile(tableCsv(["ID", "Value"], rows), ",");
    expect(exported.rows).toHaveLength(2000);
    expect(exported.rows[1999]).toEqual(["1999", '\'=HYPERLINK("bad")']);
    expect(exported.rows[0]).toEqual(["0", "A,B"]);
  });
  it("exports negative and signed numbers as numbers while still escaping formulas", () => {
    const exported = parseTableFile(tableCsv(["Amount"], [["-12.50"], ["+3"], ["-1e3"], ["-1+1"], ["@SUM(A1)"], ["+A1"]]), ",");
    expect(exported.rows).toEqual([["-12.50"], ["+3"], ["-1e3"], ["'-1+1"], ["'@SUM(A1)"], ["'+A1"]]);
  });
  it("sorts long integer IDs without losing precision", () => {
    expect(tableRowOrder([["9007199254740993"], ["9007199254740992"], ["-9007199254740993"]], "", { column: 0, descending: false })).toEqual([2, 1, 0]);
  });
  it("recognizes only supported file extensions", () => {
    expect(tableDelimiter("Report.CSV")).toBe(",");
    expect(tableDelimiter("report.tsv")).toBe("\t");
    expect(tableDelimiter("report.csv.exe")).toBeNull();
    expect(tableDelimiter("report.xlsx")).toBeNull();
  });
});

describe("isTableAmount", () => {
  it("reads prices, grouped thousands and percentages as amounts, and words or dates as not", () => {
    for (const amount of ["612", "$612", "-$1,234.50", "€9", "12%", "1234", "0.5"]) expect(isTableAmount(amount), amount).toBe(true);
    for (const text of ["TAP Air Portugal", "Thu 18:40", "2026-11-08", "$", "1,23", "12 %%"]) expect(isTableAmount(text), text).toBe(false);
  });
});
