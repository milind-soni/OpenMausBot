// What a personal Cloud calls itself to a phone: the name its owner's Cloud page and desktop app show. The Admin says it
// in its signed POST /api/cloud/plan, so a rename there never restarts the Cloud. It is kept in a file for the next start;
// until the Admin has said one, it is the name an account's Cloud has before anyone renames it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";

export const CLOUD_NAME_FILE = "cloud-name.json";
export const DEFAULT_CLOUD_NAME = "My Cloud";
// oxlint-disable-next-line no-control-regex
const name = z.string().trim().regex(/^[^\x00-\x1f\x7f]{1,80}$/);
const fileSchema = z.object({ v: z.literal(1), name });

export interface CloudName {
  name(): string;
  /** A name the Admin could not have given is passed over. */
  set(said: string): void;
}

export function createCloudName(deps: { dataDir: string }): CloudName {
  const file = join(deps.dataDir, CLOUD_NAME_FILE);
  let current: string | undefined;
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) current = parsed.data.name;
  } catch {
    // none yet, or unreadable: the default
  }
  return {
    name: () => current ?? DEFAULT_CLOUD_NAME,
    set(said) {
      const next = name.safeParse(said);
      if (!next.success || next.data === current) return;
      current = next.data;
      try {
        writeFileAtomic(file, `${JSON.stringify({ v: 1, name: current })}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`cloud name: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
