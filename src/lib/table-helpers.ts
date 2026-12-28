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

/** The number an amount stands for ("-$1,234.50" is "-1234.50"), or null for any other text. */
function amountNumber(text: string): string | null {
  return isTableNumber(text) ? text : isTableAmount(text) ? text.replace(/[$€£¥₹,%]/g, "") : null;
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
  // Prices and grouped numbers do not sort as text does, so in a column that has them every amount comes before any text.
  const amountsFirst = sort !== null && rows.some((row) => { const cell = row[sort.column] ?? ""; return isTableAmount(cell) && !isTableNumber(cell); });
  if (sort) order.sort((a, b) => {
    const left = rows[a]![sort.column] ?? "", right = rows[b]![sort.column] ?? "";
    if (!left.trim() || !right.trim()) return Number(!left.trim()) - Number(!right.trim()) || a - b;
    const leftNumber = amountNumber(left), rightNumber = amountNumber(right);
    const difference = leftNumber !== null && rightNumber !== null ? compareTableNumbers(leftNumber, rightNumber)
      : (amountsFirst ? Number(leftNumber === null) - Number(rightNumber === null) : 0) || collator.compare(left, right);
    return difference * (sort.descending ? -1 : 1) || a - b;
  });
  return order;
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
