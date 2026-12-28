import { describe, expect, it } from "vitest";

import { parseTableFile } from "./table-data";

describe("semicolon-separated CSV", () => {
  it("reads the columns Excel writes where the comma is the decimal mark", () => {
    expect(parseTableFile("\uFEFFProdukt;Preis;Lager\r\nTee;3,50;12\r\nKaffee;7,90;5\r\n", ","))
      .toEqual({ headers: ["Produkt", "Preis", "Lager"], rows: [["Tee", "3,50", "12"], ["Kaffee", "7,90", "5"]] });
    expect(parseTableFile("\r\nName;Stadt\r\nAnna;Köln\r\n", ","))
      .toEqual({ headers: ["Name", "Stadt"], rows: [["Anna", "Köln"]] });
    expect(parseTableFile('Товар;Цена, руб.;Заметка\r\n001;350;"a;b ""c""\nd"\r\n', ","))
      .toEqual({ headers: ["Товар", "Цена, руб.", "Заметка"], rows: [["001", "350", 'a;b "c"\nd']] });
  });

  it.each([
    ["semicolons inside comma-separated cells", "Name,Tags;more\nA,x;y", ["Name", "Tags;more"], [["A", "x;y"]]],
    ["one column with a semicolon in its header", "Notes; remarks\nfirst\nsecond", ["Notes; remarks"], [["first"], ["second"]]],
    ["one column with a semicolon in one cell", "Notes\nfirst; second", ["Notes"], [["first; second"]]],
    ["a quoted header with a semicolon", '"a;b"\n1\n2', ["a;b"], [["1"], ["2"]]],
    ["semicolon rows of different lengths", "a;b\n1;2;3", ["a;b"], [["1;2;3"]]],
  ])("keeps the comma reading of %s", (_, text, headers, rows) => {
    expect(parseTableFile(text, ",")).toEqual({ headers, rows });
  });

  it("still refuses files that are a table with neither separator", () => {
    expect(() => parseTableFile("a;b\n1,5;2;3", ",")).toThrow("columns");
    expect(() => parseTableFile('a;b\n"unclosed;b', ",")).toThrow("format");
    expect(() => parseTableFile("a;b\n" + "1;2\n".repeat(100_001), ",")).toThrow("size");
  });

  it("does not look for semicolons in a TSV", () => {
    expect(parseTableFile("a;b\n1;2", "\t")).toEqual({ headers: ["a;b"], rows: [["1;2"]] });
  });
});
