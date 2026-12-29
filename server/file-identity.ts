import type { BigIntStats } from "node:fs";

/** Which file this is on its disk. Windows' ids have 64 bits: read as numbers, two files side by side can have the same one. */
export function fileIdentity(stat: Pick<BigIntStats, "dev" | "ino">): string {
  return `${stat.dev}:${stat.ino}`;
}
