import { existsSync } from "node:fs";
import { join } from "node:path";

import { migrateTaskRoutingTiers } from "../shared/model-routing.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";

const TASK_ROUTING_MIGRATED = join(DATA_DIR, "task-routing-v2");

export function taskRoutingMigrationPending(unreadable: boolean): boolean {
  return !unreadable && !existsSync(TASK_ROUTING_MIGRATED);
}

export function migrateStoredTaskRouting(
  bots: Array<{ taskRouting?: boolean; taskRoutingTiers?: import("../shared/model-routing.ts").TaskRoutingTiers }>,
): boolean {
  let changed = false;
  for (const bot of bots) if (migrateTaskRoutingTiers(bot)) changed = true;
  return changed;
}

export function stampTaskRoutingMigrated(): void {
  writeFileAtomic(TASK_ROUTING_MIGRATED, "2\n", { mode: 0o600 });
}
