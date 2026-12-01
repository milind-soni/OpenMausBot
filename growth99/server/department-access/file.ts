import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "../../../server/atomic.ts";
import { EMPTY_POLICY, parseStoredPolicy, type DepartmentAccessPolicy } from "./policy.ts";

export function policyFile(dataDir: string): string {
  return join(dataDir, "growth99", "department-access.json");
}

/** A missing file is an empty policy. A damaged one throws, so the server keeps every bot as it is rather than lifting
 * the restrictions a broken file would otherwise forget. */
export function readPolicy(dataDir: string): DepartmentAccessPolicy {
  const file = policyFile(dataDir);
  if (!existsSync(file)) return { ...EMPTY_POLICY, roles: [], departments: {}, managed: {} };
  return parseStoredPolicy(JSON.parse(readFileSync(file, "utf8")));
}

export function writePolicy(dataDir: string, policy: DepartmentAccessPolicy): void {
  mkdirSync(dirname(policyFile(dataDir)), { recursive: true, mode: 0o700 });
  writeFileAtomic(policyFile(dataDir), JSON.stringify(policy, null, 2) + "\n", { mode: 0o600 });
}
