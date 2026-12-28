import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic, writeFileAtomicIfChanged } from "./atomic.ts";
import { automationStatePath } from "./automation-storage.ts";
import { parseJson } from "./schema.ts";

type Kind = "webhooks" | "triggers";
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function routed(value: unknown) {
  return record(value) && typeof value.automationId === "string";
}
function rows(value: unknown, key: string) {
  if (!record(value) || value.version !== 1) throw new Error("Invalid trigger store");
  const list = value[key] ?? (key === "deleted" ? [] : undefined);
  if (!Array.isArray(list)) throw new Error("Invalid trigger list");
  return list as unknown[];
}

export function readTriggerFile(file: string, kind: Kind) {
  const main = parseJson(readFileSync(file, "utf8"));
  const path = automationStatePath(file);
  if (!existsSync(path)) return main;
  const side = parseJson(readFileSync(path, "utf8"));
  const key = kind === "webhooks" ? "webhook" : "trigger";
  const routes = rows(side, kind), deleted = rows(side, "deleted");
  if (!record(main) || !routes.every(routed) || !deleted.every(row => record(row) && routed(row[key])))
    throw new Error("Invalid event route");
  return { ...main, [kind]: [...rows(main, kind), ...routes], deleted: [...rows(main, "deleted"), ...deleted] };
}

export function writeTriggerFile(file: string, kind: Kind, value: Record<string, unknown>) {
  const path = automationStatePath(file);
  const key = kind === "webhooks" ? "webhook" : "trigger";
  const removed = (row: unknown) => record(row) && routed(row[key]);
  const all = rows(value, kind), deleted = rows(value, "deleted");
  const active = all.filter(routed), gone = deleted.filter(removed);
  const split = active.length || gone.length || existsSync(path);
  const legacy = split ? { ...value, [kind]: all.filter(item => !routed(item)), deleted: deleted.filter(item => !removed(item)) } : value;
  if (split) writeFileAtomicIfChanged(path, JSON.stringify({ version: 1, [kind]: active, deleted: gone }), { mode: 0o600 });
  writeFileAtomic(file, JSON.stringify(legacy, null, 2), { mode: 0o600 });
}
