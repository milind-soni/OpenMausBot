import { utils, type WorkBook } from "xlsx";
import { clampSheetRange } from "./office-limits";
import type { SheetPlace } from "./sheet-cells";

export interface SheetData extends SheetPlace {
  name: string;
  rows: string[][];
  truncated: boolean;
  columnsCut: boolean;
}

/** Each sheet's header row plus up to `limit` data rows, inside the column and cell caps, without its blank rows, and
 * with the sheet row each row came from. SheetJS's `sheetRows` counts from row 1 of the sheet, so on a sheet whose
 * data starts lower down the parser can stop before `limit`; `!ref` then ends above the range being read. */
export function readSheets(book: WorkBook, limit: number): SheetData[] {
  return book.SheetNames.map((name) => {
    const sheet = book.Sheets[name];
    const ref = sheet?.["!fullref"] ?? sheet?.["!ref"];
    if (!sheet || !ref) return { name, rows: [], rowNumbers: [], firstColumn: 0, truncated: false, columnsCut: false };
    const { range, rowsCut, columnsCut } = clampSheetRange(utils.decode_range(ref), limit + 1);
    const parsed = sheet["!ref"] ? utils.decode_range(sheet["!ref"]) : range;
    const read = utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "", blankrows: true, range });
    const rows: string[][] = [];
    const rowNumbers: number[] = [];
    read.forEach((row, index) => {
      const cells = row.map((cell) => String(cell ?? ""));
      if (!cells.some(Boolean)) return;
      rows.push(cells);
      rowNumbers.push(range.s.r + index + 1);
    });
    return { name, rows, rowNumbers, firstColumn: range.s.c, truncated: rowsCut || parsed.e.r < range.e.r, columnsCut };
  });
}
