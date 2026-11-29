export type PromptPriority = "protected" | "required" | "optional";

export type PromptRecord = {
  id: string;
  version: number;
  text: string;
  source: string;
  scope: string[];
  priority: PromptPriority;
  active: boolean;
  expiresAt?: string;
};

export type CompiledPromptRecord<T extends PromptRecord = PromptRecord> = T & { manifestIndex: number; bytes: number };

const PRIORITY_ORDER: Record<PromptPriority, number> = { protected: 0, required: 1, optional: 2 };

export function compilePromptRecords<T extends PromptRecord>(
  records: readonly T[],
  now = new Date(),
): CompiledPromptRecord<T>[] {
  const active = records
    .map((record, manifestIndex) => ({ ...record, scope: [...record.scope], manifestIndex }))
    .filter((record) => record.active && (!record.expiresAt || Date.parse(record.expiresAt) > now.getTime()));
  const seen = new Set<string>();
  for (const record of active) {
    const key = `${record.id}\u0000${record.version}`;
    if (seen.has(key)) throw new Error(`Duplicate active prompt record: ${record.id}@${record.version}`);
    seen.add(key);
  }
  const selected = new Map<string, typeof active[number]>();
  for (const record of active) {
    const current = selected.get(record.id);
    if (!current || record.version > current.version) selected.set(record.id, record);
  }
  return [...selected.values()]
    .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || a.manifestIndex - b.manifestIndex)
    .map((record) => ({ ...record, bytes: Buffer.byteLength(record.text, "utf8") }));
}

export type PromptManifestEntry = {
  id: string;
  bytes: number;
  position: number;
  partition: "stable" | "volatile";
};

export type PromptManifest = {
  version: 1;
  bytes: number;
  stableBytes: number;
  volatileBytes: number;
  entries: PromptManifestEntry[];
};

export function promptManifest(
  sections: readonly { id: string; bytes: number }[],
  volatileIds: ReadonlySet<string>,
): PromptManifest {
  const entries = sections.map((section, position) => ({
    id: section.id,
    bytes: section.bytes,
    position,
    partition: volatileIds.has(section.id) ? "volatile" as const : "stable" as const,
  }));
  const bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
  const volatileBytes = entries.reduce((total, entry) => total + (entry.partition === "volatile" ? entry.bytes : 0), 0);
  return { version: 1, bytes, stableBytes: bytes - volatileBytes, volatileBytes, entries };
}
