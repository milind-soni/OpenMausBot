/** Security: an Office file is a zip whose parts can expand far past the download limit; a preview refuses one whose
 * parts declare more than this unpacked. */
export const OFFICE_EXPANDED_MAX_BYTES = 200 * 1024 * 1024;
/** A viewer gives up on a worker that is still reading after this long. */
export const OFFICE_WORKER_BUDGET_MS = 30_000;
export const SHEET_MAX_COLUMNS = 200;
export const SHEET_MAX_CELLS = 2_000_000;

/** The total unpacked size the zip's central directory declares, or null when it is not a readable zip. */
export function zipExpandedSize(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) return null;
  const entries = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  let total = 0;
  for (let index = 0; index < entries; index += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return null;
    const size = view.getUint32(at + 24, true);
    // ZIP64 parts mark their size as 0xFFFFFFFF; count them as over the limit rather than read the extra field.
    total += size === 0xffffffff ? OFFICE_EXPANDED_MAX_BYTES + 1 : size;
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return total;
}

/** Throws "size" for a zip that would unpack past the limit, "format" for one that is not a zip. */
export function assertOfficeZipFits(bytes: Uint8Array, limit = OFFICE_EXPANDED_MAX_BYTES): void {
  const size = zipExpandedSize(bytes);
  if (size === null) throw new Error("format");
  if (size > limit) throw new Error("size");
}

export interface CellRange { s: { r: number; c: number }; e: { r: number; c: number } }

/** The part of a sheet's declared range a preview reads: at most `maxRows` rows past the first, SHEET_MAX_COLUMNS
 * columns, and SHEET_MAX_CELLS cells, and whether it had to cut columns or rows. */
export function clampSheetRange(range: CellRange, maxRows: number): { range: CellRange; columnsCut: boolean; rowsCut: boolean } {
  const columns = Math.min(range.e.c - range.s.c + 1, SHEET_MAX_COLUMNS);
  const rows = Math.min(range.e.r - range.s.r + 1, maxRows, Math.max(1, Math.floor(SHEET_MAX_CELLS / columns)));
  return {
    range: { s: range.s, e: { r: range.s.r + rows - 1, c: range.s.c + columns - 1 } },
    columnsCut: columns < range.e.c - range.s.c + 1,
    rowsCut: rows < range.e.r - range.s.r + 1,
  };
}
