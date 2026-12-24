import { readSync } from "node:fs";

/** Fills fixed-size backup metadata at its file offset, returning false only at an early EOF. */
export function readBackupBytes(fd: number, bytes: Buffer, position: number): boolean {
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, position + offset);
    if (count === 0) return false;
    offset += count;
  }
  return true;
}
