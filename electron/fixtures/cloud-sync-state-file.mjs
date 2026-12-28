import { readFileSync } from "node:fs";

/** SQLite's file change counter (file format, header offset 24): one more for each commit while the journal is not WAL. */
export const commitCount = (file) => readFileSync(file).readUInt32BE(24);
