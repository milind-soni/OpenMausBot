/** Where a sheet's rows sit in the spreadsheet: the sheet row number (1-based) of each row read, and the index (0-based)
 * of its first column. */
export interface SheetPlace {
  rowNumbers: number[];
  firstColumn: number;
}

export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

function columnIndex(name: string): number {
  let index = 0;
  for (const letter of name) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

/** The spreadsheet's name for a cell read at `row` and `column` of the sheet's rows. */
export function cellName(place: SheetPlace, row: number, column: number): string | undefined {
  const number = place.rowNumbers[row];
  return number === undefined ? undefined : `${columnName(place.firstColumn + column)}${number}`;
}

/** One cell ("B4"), or the block the cells span, top left to bottom right ("B2:C5"). */
export function cellBlock(cells: readonly string[]): string {
  const places = cells.map((cell) => {
    const [, letters = "A", digits = "1"] = /^([A-Z]+)(\d+)$/.exec(cell) ?? [];
    return { column: columnIndex(letters), row: Number(digits) };
  });
  const columns = places.map((each) => each.column);
  const rows = places.map((each) => each.row);
  const top = `${columnName(Math.min(...columns))}${Math.min(...rows)}`;
  const bottom = `${columnName(Math.max(...columns))}${Math.max(...rows)}`;
  return top === bottom ? top : `${top}:${bottom}`;
}
