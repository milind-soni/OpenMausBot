import { read } from "xlsx";
import { assertOfficeZipFits } from "./office-limits";
import { readSheets } from "./xlsx-sheets";

const FIRST_ROWS = 200;
const SHEET_MAX_ROWS = 20_000;

self.onmessage = (event: MessageEvent<{ bytes: ArrayBuffer }>) => {
  try {
    const bytes = new Uint8Array(event.data.bytes);
    // Legacy .xls files are not zips; their size is bounded by the download limit.
    if (bytes[0] === 0x50 && bytes[1] === 0x4b) assertOfficeZipFits(bytes);
    self.postMessage({ sheets: readSheets(read(bytes, { type: "array", dense: true, sheetRows: FIRST_ROWS + 1 }), FIRST_ROWS), partial: true });
    self.postMessage({ sheets: readSheets(read(bytes, { type: "array", dense: true, sheetRows: SHEET_MAX_ROWS + 1 }), SHEET_MAX_ROWS), partial: false });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "format" });
  }
};
