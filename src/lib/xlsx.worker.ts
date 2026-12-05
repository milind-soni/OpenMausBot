import { read, utils, type WorkBook } from "xlsx";
import { assertOfficeZipFits, clampSheetRange } from "./office-limits";

export interface SheetData {
  name: string;
  rows: string[][];
  truncated: boolean;
  columnsCut: boolean;
}

const FIRST_ROWS = 200;
const SHEET_MAX_ROWS = 20_000;

/** Each sheet's header row plus up to `limit` data rows, inside the column and cell caps. */
function sheets(book: WorkBook, limit: number): SheetData[] {
  return book.SheetNames.map((name) => {
    const sheet = book.Sheets[name];
    const ref = sheet?.["!fullref"] ?? sheet?.["!ref"];
    if (!sheet || !ref) return { name, rows: [], truncated: false, columnsCut: false };
    const { range, rowsCut, columnsCut } = clampSheetRange(utils.decode_range(ref), limit + 1);
    const rows = utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "", blankrows: false, range });
    return { name, rows: rows.map((row) => row.map((cell) => String(cell ?? ""))), truncated: rowsCut, columnsCut };
  });
}

self.onmessage = (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    const bytes = new Uint8Array(event.data.bytes);
    // Legacy .xls files are not zips; their size is bounded by the download limit.
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) assertOfficeZipFits(bytes);
    self.postMessage({ sheets: sheets(read(bytes, { type: "array", dense: true, sheetRows: FIRST_ROWS + 1 }), FIRST_ROWS), partial: true });
    self.postMessage({ sheets: sheets(read(bytes, { type: "array", dense: true, sheetRows: SHEET_MAX_ROWS + 1 }), SHEET_MAX_ROWS), partial: false });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
