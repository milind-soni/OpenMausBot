// Immutable snapshots for skill folder, scope and archive changes.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { CatalogSnapshot, CatalogTarget } from "./skill-catalog-store.ts";

export interface CatalogRevision {
  id: string;
  target: string;
  createdAt: number;
  parent?: string;
  snapshot: CatalogSnapshot | null;
}

function filesDigest(files: CatalogSnapshot["files"]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content).digest("hex")}\n`);
  }
  return hash.digest("hex");
}

export function catalogSnapshotDigest(snapshot: CatalogSnapshot | null): string {
  if (!snapshot) return "absent";
  return createHash("sha256").update(JSON.stringify({
    files: filesDigest(snapshot.files),
    source: snapshot.source,
    description: snapshot.description,
    warnings: snapshot.warnings,
    enabled: snapshot.enabled,
    scope: snapshot.scope,
    library: snapshot.library,
    workspace: snapshot.workspace,
  })).digest("hex");
}

export function catalogTargetKey(target: CatalogTarget): string {
  return `${target.kind}\0${target.botId ?? ""}\0${target.name}`;
}

function revisionRoot(dataDir: string, target: string): string {
  return join(dataDir, "skill-catalog", "revisions", createHash("sha256").update(target).digest("hex").slice(0, 32));
}

function revisionPath(dataDir: string, target: string, id: string): string {
  return join(revisionRoot(dataDir, target), `${id}.json`);
}

export function saveCatalogRevision(
  dataDir: string,
  target: string,
  snapshot: CatalogSnapshot | null,
  parent?: string,
): CatalogRevision {
  const revision: CatalogRevision = {
    id: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
    target,
    createdAt: Date.now(),
    ...(parent ? { parent } : {}),
    snapshot,
  };
  const root = revisionRoot(dataDir, target);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  writeFileAtomic(revisionPath(dataDir, target, revision.id), `${JSON.stringify(revision)}\n`, { mode: 0o600 });
  const kept = listCatalogRevisions(dataDir, target).slice(20);
  for (const old of listCatalogRevisions(dataDir, target).slice(20)) {
    if (kept.some((keep) => keep.id === old.id)) continue;
    rmSync(revisionPath(dataDir, target, old.id), { force: true });
  }
  return revision;
}

export function listCatalogRevisions(dataDir: string, target: string): CatalogRevision[] {
  const root = revisionRoot(dataDir, target);
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const revisions: CatalogRevision[] = [];
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, name), "utf8")) as CatalogRevision;
      if (parsed && typeof parsed.id === "string") revisions.push(parsed);
    } catch {}
  }
  return revisions.sort((a, b) => b.createdAt - a.createdAt);
}

export function latestCatalogRevisionForSnapshot(
  dataDir: string,
  target: string,
  snapshot: CatalogSnapshot | null,
): CatalogRevision | undefined {
  const digest = catalogSnapshotDigest(snapshot);
  return listCatalogRevisions(dataDir, target).find((revision) => catalogSnapshotDigest(revision.snapshot) === digest);
}

export function recordCatalogRevision(
  dataDir: string,
  target: string,
  before: CatalogSnapshot | null,
  after: CatalogSnapshot | null,
): CatalogRevision {
  let parent = latestCatalogRevisionForSnapshot(dataDir, target, before);
  if (!parent && before) parent = saveCatalogRevision(dataDir, target, before);
  return saveCatalogRevision(dataDir, target, after, parent?.id);
}

export function readCatalogRevision(dataDir: string, target: string, revision: string): CatalogRevision | null {
  const wanted = revision.trim().toLowerCase();
  const found = listCatalogRevisions(dataDir, target).find((one) => one.id === wanted || one.id.startsWith(wanted));
  if (found) return found;
  try {
    return JSON.parse(readFileSync(revisionPath(dataDir, target, revision), "utf8")) as CatalogRevision;
  } catch {
    return null;
  }
}

export function previousCatalogSnapshot(dataDir: string, target: string, current: CatalogSnapshot | null): CatalogRevision | null {
  const latest = latestCatalogRevisionForSnapshot(dataDir, target, current);
  if (!latest) return null;
  if (latest.parent) {
    const parent = readCatalogRevision(dataDir, target, latest.parent);
    if (parent) return parent;
  }
  return listCatalogRevisions(dataDir, target).find((one) => one.createdAt < latest.createdAt) ?? null;
}
