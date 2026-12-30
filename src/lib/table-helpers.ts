export const TABLE_FILE_MAX_BYTES = 10 * 1024 * 1024;

export interface TextTable { headers: string[]; rows: string[][] }
export type TableSort = { column: number; descending: boolean } | null;

export function tableDelimiter(name: string): "," | "\t" | null {
  return /\.csv$/i.test(name) ? "," : /\.tsv$/i.test(name) ? "\t" : null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
export function isTableNumber(text: string): boolean { return NUMBER.test(text.trim()); }

const AMOUNT = /^[+-]?[$€£¥₹]?\d{1,3}(?:,?\d{3})*(?:\.\d+)?%?$/;
/** A cell that reads as a quantity (a plain number, a price, a percentage), so its column lines up on the right. */
export function isTableAmount(text: string): boolean { return isTableNumber(text) || AMOUNT.test(text.trim()); }

/** A quantity as written: a sign or accounting brackets, a currency or percent sign on one side, and its digits. */
const QUANTITY = /^(\()?([+\-\u2212]?)(?:[$€£¥₹]\s?)?(\d[\d.,\s]*?)(?:\s?[$€£¥₹%])?(\))?$/;
const GROUPED = { ".": /^\d{1,3}(?:,?\d{3})*(?:\.\d+)?$/, ",": /^\d{1,3}(?:[.\s]?\d{3})*(?:,\d+)?$/ };

/** The number a quantity stands for, given its decimal mark: "-$1,234.50" is "-1234.50", "(1.234,50 €)" too. */
function quantity(text: string, decimal: "." | ","): string | null {
  if (decimal === "." && isTableNumber(text)) return text.trim();
  const [, open, sign, digits, close] = QUANTITY.exec(text.trim()) ?? [];
  if (!digits || !open !== !close || !GROUPED[decimal].test(digits)) return null;
  const plain = decimal === "." ? digits.replace(/,/g, "") : digits.replace(/[.\s]/g, "").replace(",", ".");
  return (open || sign === "-" || sign === "\u2212" ? "-" : "") + plain;
}

/** The numbers of a column whose cells with a digit are all quantities with one decimal mark. Null for any other column
 * (dates, "$10 each") and for one with nothing to read: plain numbers, or "(1)", "(2)" as list marks. */
function columnQuantities(cells: readonly string[]): (string | null)[] | null {
  if (!cells.some((cell) => /\d/.test(cell) && !isTableNumber(cell) && !cell.trim().startsWith("("))) {
    // Parenthesized prices or percentages can establish a loss column unless it also contains list labels.
    if (!cells.some((cell) => /[$€£¥₹%]/.test(cell) && /\d/.test(cell))) return null;
    if (cells.some((cell) => /^\(\d+\)$/.test(cell.trim()))) return null;
  }
  for (const decimal of [".", ","] as const) {
    const values = cells.map((cell) => quantity(cell, decimal));
    if (values.every((value, index) => value !== null || !/\d/.test(cells[index]!))) return values;
  }
  return null;
}

function decimalParts(text: string): { sign: number; order: bigint; digits: string } {
  const negative = text.startsWith("-");
  const [mantissa = "", exponent = "0"] = text.replace(/^[+-]/, "").toLowerCase().split("e");
  const dot = mantissa.indexOf(".");
  const decimals = dot < 0 ? 0 : mantissa.length - dot - 1;
  const digits = mantissa.replace(".", "").replace(/^0+/, "");
  if (!digits) return { sign: 0, order: 0n, digits: "" };
  return { sign: negative ? -1 : 1, order: BigInt(exponent) + BigInt(digits.length - decimals), digits: digits.replace(/0+$/, "") };
}

/** Different floating-point values keep decimal order; equal rounded values need their original decimal digits. */
function compareTableNumbers(left: string, right: string): number {
  const l = Number(left), r = Number(right);
  if (l < r) return -1;
  if (l > r) return 1;
  const a = decimalParts(left.trim()), b = decimalParts(right.trim());
  if (a.sign !== b.sign) return a.sign - b.sign;
  if (!a.sign) return 0;
  const magnitude = a.order < b.order ? -1 : a.order > b.order ? 1
    : a.digits < b.digits ? -1 : a.digits > b.digits ? 1 : 0;
  return a.sign * magnitude;
}

export function tableRowOrder(rows: readonly (readonly string[])[], query: string, sort: TableSort): number[] {
  const needle = query.trim().toLocaleLowerCase();
  const order = rows.flatMap((row, index) => !needle || row.some((cell) => cell.toLocaleLowerCase().includes(needle)) ? [index] : []);
  if (!sort) return order;
  const cells = rows.map((row) => row[sort.column] ?? "");
  const quantities = columnQuantities(cells);
  return order.sort((a, b) => {
    const left = cells[a]!, right = cells[b]!;
    if (!left.trim() || !right.trim()) return Number(!left.trim()) - Number(!right.trim()) || a - b;
    const l = quantities?.[a] ?? null, r = quantities?.[b] ?? null;
    // "N/A" beside prices has no value: like an empty cell, it stays last in both directions.
    if ((l === null) !== (r === null)) return l === null ? 1 : -1;
    const difference = l !== null && r !== null ? compareTableNumbers(l, r)
      : isTableNumber(left) && isTableNumber(right) ? compareTableNumbers(left, right) : collator.compare(left, right);
    return difference * (sort.descending ? -1 : 1) || a - b;
  });
}

/** A cell a spreadsheet would read as a formula; a plain number such as -12.50 is a number, not a formula. */
const FORMULA = /^(?![+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$)[=+\-@\t\r]/i;
const NEEDS_QUOTES = /[",\r\n]/;

function csvCell(value: string): string {
  const safe = FORMULA.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function tableCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [headers, ...rows].map((row) => row.map((cell) => csvCell(cell ?? "")).join(",")).join("\r\n");
}
