// The data folder's format marker, and the rule that makes an update safe to roll back: what version N writes, version
// N-1 can still read (CONTRIBUTING.md, "Changing how data is stored"). A server that finds data in a format it cannot
// read refuses to start before it touches a file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { commitFlipMarker, settleFlippingAtStart } from "./registry-flipping.ts";
import { folderState } from "./registry-state.ts";

/**
 * `writes`: the format this version leaves the data folder in. `reads`: the newest format it can read, which may be
 * ahead of the writer. A change the previous release cannot read takes two releases: raise `reads` (and ship the code that reads
 * the new format) in one, raise `writes` in the next. server/data-format.test.ts fails on any other step.
 */
export const DATA_FORMAT = { writes: 2, reads: 4 } as const;

export const DATA_FORMAT_FILE = "data-format.json";

export interface DataFormatMarker {
  /** The newest format a server has left this folder in. A folder without the file is format 1. */
  format: number;
  /** The version that wrote it. */
  writtenBy: string;
  writtenAt: string;
}

/** `message` is whole sentences for the server's owner, and the only line the server prints before it exits. */
export class DataFormatError extends Error {
  override name = "DataFormatError";
}

/** The marker in the folder; null when there is none, "unreadable" when there is one whose format cannot be told. */
function markerIn(dataDir: string): DataFormatMarker | null | "unreadable" {
  const file = join(dataDir, DATA_FORMAT_FILE);
  try {
    // A byte-order mark is what some editors put in front of JSON; the format behind it is still readable.
    const marker = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Partial<DataFormatMarker> | null;
    if (marker && typeof marker.format === "number" && Number.isInteger(marker.format) && marker.format >= 1) {
      return { format: marker.format, writtenBy: typeof marker.writtenBy === "string" ? marker.writtenBy : "unknown", writtenAt: typeof marker.writtenAt === "string" ? marker.writtenAt : "" };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  return "unreadable";
}

/** The folder's format for reports: 1 without a marker, null when the marker cannot be read. Never throws or logs. */
export function folderDataFormat(dataDir: string): number | null {
  const marker = markerIn(dataDir);
  return marker === "unreadable" ? null : marker?.format ?? 1;
}

/**
 * Null when the folder has no marker. A marker that cannot be read (empty or NUL-filled after a power loss, not
 * readable by this user) is format 1 while this version writes nothing newer (`writes` 1): every version before this
 * one already takes such a marker as format 1, so refusing here would protect no data and stop a healthy install. Once
 * this version writes format 2 its format is unknown, and this throws.
 */
export function readDataFormat(dataDir: string, writes: number = DATA_FORMAT.writes): DataFormatMarker | null {
  const marker = markerIn(dataDir);
  if (marker !== "unreadable") return marker;
  const file = join(dataDir, DATA_FORMAT_FILE);
  if (writes <= 1) {
    console.warn(`[data-format] ${file} cannot be read; taking the data as format 1, the only format any version has written.`);
    return null;
  }
  throw new DataFormatError(`OpenMausBot startup failed: ${file} cannot be read, so this version cannot tell whether it understands the data in ${dataDir}. Nothing was changed. Restore the marker from the same snapshot as the data, or restore the whole data folder from a backup.`);
}

/** Throws, having changed nothing, when a newer version left the data in a format `reads` does not cover. */
export function checkDataFormat(dataDir: string, version: string, reads: number = DATA_FORMAT.reads, writes: number = DATA_FORMAT.writes): void {
  const marker = readDataFormat(dataDir, writes);
  if (marker && marker.format > reads) throw newerData(dataDir, version, marker);
}

function newerData(dataDir: string, version: string, marker: DataFormatMarker): DataFormatError {
  return new DataFormatError(
    `OpenMausBot startup failed: the data in ${dataDir} was written by a newer OpenMausBot (${marker.writtenBy}), in a format this version (${version}) cannot read. Nothing was changed. `
    + `Install OpenMausBot ${marker.writtenBy} or newer, or put back the copy of the data taken before that update.`,
  );
}

/**
 * Records that this version has run on the folder. Never lowers a marker: an older version that could read the data
 * leaves it. A marker is optional for format 1. A server writing a newer format needs the marker to protect that data
 * against rollback, so a failed write throws DataFormatError before stores can open.
 */
export function stampDataFormat(
  dataDir: string,
  version: string,
  format: { writes: number; reads: number } = DATA_FORMAT,
  write: (path: string, text: string) => void = writeFileAtomic,
): void {
  const marker = readDataFormat(dataDir, format.writes);
  if (marker && marker.format > format.reads) throw newerData(dataDir, version, marker);
  if (marker && marker.format >= format.writes) return;
  const file = join(dataDir, DATA_FORMAT_FILE);
  const next: DataFormatMarker = { format: format.writes, writtenBy: version, writtenAt: new Date().toISOString() };
  try {
    write(file, `${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (format.writes > 1) {
      throw new DataFormatError(`OpenMausBot startup failed: could not write data format ${format.writes} to ${file} (${detail}). Fix the marker write error, then restart.`);
    }
    console.warn(`[data-format] could not write ${file} (${detail}); starting without it.`);
  }
}

export interface ReleasedDataFormat {
  version: string;
  writes: number;
  reads: number;
  /** The last published release confirmed by prepare-release.yml when this version was prepared. */
  published?: { version: string; writes: number; reads: number };
}

/**
 * Why `current` may not follow `released` (the last release's formats), or null. The last release must be able to read
 * what this one writes, and no number goes down or skips.
 */
export function dataFormatStepProblem(current: { writes: number; reads: number }, released: ReleasedDataFormat): string | null {
  if (current.reads < current.writes) return `reads (${current.reads}) is below writes (${current.writes}): a version reads what it writes`;
  if (current.writes < released.writes || current.reads < released.reads) return `the data format went down from release ${released.version} (writes ${released.writes}, reads ${released.reads})`;
  if (current.writes > released.reads) {
    return `writes is ${current.writes}, and release ${released.version} reads only up to ${released.reads}: rolling back to it would leave data it cannot read. `
      + `Raise reads to ${current.writes} now, with the code that reads the new format, and raise writes in the release after that one`;
  }
  if (current.reads > released.reads + 1) return `reads went from ${released.reads} to ${current.reads}: one format at a time`;
  return null;
}

/**
 * At start: `check` before anything in the folder is created, migrated or locked, `stamp` once the folder is this
 * server's (after a pending restore, which may bring another marker). Unreadable data ends the process with the one
 * plain line, last in the log, where an updater looks for why the new version did not start.
 */
export function dataFormatAtStart(step: "check" | "stamp", dataDir: string, version: string): void {
  try {
    if (step === "check") checkDataFormat(dataDir, version);
    else {
      stampDataFormat(dataDir, version);
      // A flipped folder found with a marker below 3 has marker 3 written again before any store opens. First, while
      // the marker still says less, the one case that goes back to the JSON is decided (registry-flipping.ts): that
      // folder is unflipped again and keeps its marker, so older releases can still open it.
      const marker = readDataFormat(dataDir, DATA_FORMAT.writes);
      const below = !marker || marker.format < 3;
      if (!(below && settleFlippingAtStart(dataDir, marker?.format ?? null)) && folderState(dataDir).flipped) {
        if (below) {
          console.warn(`[data-format] flipped folder in ${dataDir} had marker ${marker?.format ?? "none"}; re-stamping format 3`);
          stampDataFormat(dataDir, version, { writes: 3, reads: DATA_FORMAT.reads });
        }
        commitFlipMarker(dataDir);
      }
    }
  } catch (error) {
    if (!(error instanceof DataFormatError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
