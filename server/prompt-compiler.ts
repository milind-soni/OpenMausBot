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
  shedClass?: PromptShedClass;
};

export type PromptShedClass =
  | "stale-history"
  | "optional-reference"
  | "resolved-state"
  | "older-recent-work";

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

const SHED_ORDER: Record<PromptShedClass, number> = {
  "stale-history": 0,
  "optional-reference": 1,
  "resolved-state": 2,
  "older-recent-work": 3,
};

export type PromptBudgetResult<T extends PromptRecord = PromptRecord> = {
  records: CompiledPromptRecord<T>[];
  omitted: CompiledPromptRecord<T>[];
  bytes: number;
  budgetBytes: number;
};

export function applyPromptBudget<T extends PromptRecord>(
  records: readonly CompiledPromptRecord<T>[],
  budgetBytes: number,
): PromptBudgetResult<T> {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0) throw new Error("Prompt budget must be a non-negative integer");
  const requiredBytes = records
    .filter(({ priority }) => priority !== "optional")
    .reduce((total, { bytes }) => total + bytes, 0);
  if (requiredBytes > budgetBytes) {
    throw new Error(`Prompt budget ${budgetBytes} cannot contain ${requiredBytes} protected and required bytes`);
  }
  const omitted = new Set<CompiledPromptRecord<T>>();
  let bytes = records.reduce((total, record) => total + record.bytes, 0);
  const candidates = records
    .filter(({ priority }) => priority === "optional")
    .sort((a, b) => {
      const aOrder = a.shedClass === undefined ? Number.MAX_SAFE_INTEGER : SHED_ORDER[a.shedClass];
      const bOrder = b.shedClass === undefined ? Number.MAX_SAFE_INTEGER : SHED_ORDER[b.shedClass];
      return aOrder - bOrder || a.manifestIndex - b.manifestIndex;
    });
  for (const record of candidates) {
    if (bytes <= budgetBytes) break;
    omitted.add(record);
    bytes -= record.bytes;
  }
  return {
    records: records.filter((record) => !omitted.has(record)),
    omitted: records.filter((record) => omitted.has(record)),
    bytes,
    budgetBytes,
  };
}

export type PromptReference<T extends PromptRecord = PromptRecord> = T & { capability: string };

export function mountPromptReferences<T extends PromptRecord>(
  references: readonly PromptReference<T>[],
  capabilities: ReadonlySet<string>,
): T[] {
  return references
    .filter(({ capability }) => capabilities.has(capability))
    .map(({ capability: _capability, ...record }) => record as T);
}

export type TurnCheckpoint = {
  objective: string;
  status: string;
  constraints: string[];
  blocker?: string;
  owner?: string;
  nextAction: string;
  links: string[];
};

export function serializeTurnCheckpoint(checkpoint: TurnCheckpoint): string {
  return JSON.stringify({
    objective: checkpoint.objective,
    status: checkpoint.status,
    constraints: [...checkpoint.constraints],
    ...(checkpoint.blocker === undefined ? {} : { blocker: checkpoint.blocker }),
    ...(checkpoint.owner === undefined ? {} : { owner: checkpoint.owner }),
    nextAction: checkpoint.nextAction,
    links: [...checkpoint.links],
  });
}

export function parseTurnCheckpoint(serialized: string): TurnCheckpoint {
  const value: unknown = JSON.parse(serialized);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid turn checkpoint");
  const checkpoint = value as Record<string, unknown>;
  if (
    typeof checkpoint.objective !== "string"
    || typeof checkpoint.status !== "string"
    || !Array.isArray(checkpoint.constraints)
    || !checkpoint.constraints.every((item) => typeof item === "string")
    || (checkpoint.blocker !== undefined && typeof checkpoint.blocker !== "string")
    || (checkpoint.owner !== undefined && typeof checkpoint.owner !== "string")
    || typeof checkpoint.nextAction !== "string"
    || !Array.isArray(checkpoint.links)
    || !checkpoint.links.every((item) => typeof item === "string")
  ) throw new Error("Invalid turn checkpoint");
  return {
    objective: checkpoint.objective,
    status: checkpoint.status,
    constraints: checkpoint.constraints as string[],
    ...(checkpoint.blocker === undefined ? {} : { blocker: checkpoint.blocker as string }),
    ...(checkpoint.owner === undefined ? {} : { owner: checkpoint.owner as string }),
    nextAction: checkpoint.nextAction,
    links: checkpoint.links as string[],
  };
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
