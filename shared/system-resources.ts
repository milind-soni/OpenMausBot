/** GET /api/diagnostics/system reports the whole machine and the volume holding app data. */
export interface SystemResources {
  memory: { totalBytes: number; freeBytes: number };
  /** Null until the server took two reads a moment apart. */
  cpu: { cores: number; usedPercent: number | null };
  /** Null where the volume could not be read. */
  disk: { totalBytes: number; freeBytes: number } | null;
  /** Epoch ms of the reading. */
  at: number;
}
