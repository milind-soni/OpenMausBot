import { read, utils, type WorkBook } from "xlsx";
import { assertOfficeZipInflates, clampSheetRange, WORKBOOK_EXPANDED_MAX_BYTES } from "./office-limits";

export interface SheetData {
  name: string;
  rows: string[][];
  truncated: boolean;
  columnsCut: boolean;
}

const FIRST_ROWS = 200;
const SHEET_MAX_ROWS = 20_000;

/** Each sheet's header row plus up to `limit` data rows, inside the column and cell caps. SheetJS's `sheetRows` counts
 * from row 1 of the sheet, so on a sheet whose data starts lower down the parser can stop before `limit`; `!ref` then
 * ends above the range being read. */
export function sheetsOf(book: WorkBook, limit: number): SheetData[] {
  return book.SheetNames.map((name) => {
    const sheet = book.Sheets[name];
    const ref = sheet?.["!fullref"] ?? sheet?.["!ref"];
    if (!sheet || !ref) return { name, rows: [], truncated: false, columnsCut: false };
    const { range, rowsCut, columnsCut } = clampSheetRange(utils.decode_range(ref), limit + 1);
    const parsed = sheet["!ref"] ? utils.decode_range(sheet["!ref"]) : range;
    const rows = utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: "", blankrows: false, range });
    return { name, rows: rows.map((row) => row.map((cell) => String(cell ?? ""))), truncated: rowsCut || parsed.e.r < range.e.r, columnsCut };
  });
}

/** Posts the first rows of every sheet, then up to SHEET_MAX_ROWS of each. */
export async function readWorkbook(bytes: Uint8Array, post: (message: { sheets: SheetData[]; partial: boolean }) => void): Promise<void> {
  // Legacy .xls files are not zips; their size is bounded by the download limit.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) await assertOfficeZipInflates(bytes, WORKBOOK_EXPANDED_MAX_BYTES);
  post({ sheets: sheetsOf(read(bytes, { type: "array", dense: true, sheetRows: FIRST_ROWS + 1 }), FIRST_ROWS), partial: true });
  post({ sheets: sheetsOf(read(bytes, { type: "array", dense: true, sheetRows: SHEET_MAX_ROWS + 1 }), SHEET_MAX_ROWS), partial: false });
}
