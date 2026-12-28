import Papa from "papaparse";
import type { TextTable } from "./table-helpers";

export {
  isTableAmount,
  TABLE_FILE_MAX_BYTES,
  tableCsv,
  tableDelimiter,
  tableRowOrder,
} from "./table-helpers";

const MAX_ROWS = 100_000;
const MAX_COLUMNS = 200;
const MAX_CELLS = 500_000;

/** Strings stay strings: leading zeroes and long IDs must never be coerced. */
function readTable(text: string, delimiter: "," | ";" | "\t"): TextTable {
  if (text.includes("\0")) throw new Error("format");
  const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), {
    delimiter, skipEmptyLines: true, preview: MAX_ROWS + 2,
  });
  if (parsed.errors.length) throw new Error("format");
  const [headers = [], ...rows] = parsed.data;
  const columns = Math.max(headers.length, ...rows.slice(0, 1).map((row) => row.length));
  if (rows.length > MAX_ROWS || parsed.meta.truncated || columns > MAX_COLUMNS) throw new Error("size");
  let cells = headers.length;
  for (const row of rows) {
    cells += row.length;
    if (cells > MAX_CELLS || row.length > MAX_COLUMNS) throw new Error("size");
    if (row.length !== headers.length) throw new Error("columns");
  }
  return { headers, rows };
}

/** Excel separates a .csv with semicolons where the comma is the decimal mark. */
function readSemicolonTable(text: string): TextTable | null {
  try {
    const table = readTable(text, ";");
    return table.headers.length > 1 ? table : null;
  } catch { return null; }
}

export function parseTableFile(text: string, delimiter: "," | "\t"): TextTable {
  if (delimiter === "\t") return readTable(text, delimiter);
  try {
    const table = readTable(text, delimiter);
    return table.headers.length > 1 ? table : readSemicolonTable(text) ?? table;
  } catch (error) {
    const table = readSemicolonTable(text);
    if (!table) throw error;
    return table;
  }
}
