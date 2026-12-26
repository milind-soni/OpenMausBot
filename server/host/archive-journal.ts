import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";

const snapshot = z.object({
  threadId: z.string(),
  newest: z.string().optional(),
  cursor: z.string().optional(),
  target: z.object({ kind: z.enum(["room", "bot"]), id: z.string() }),
  viewer: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("sole"), person: z.string().optional(), items: z.array(z.string()) }),
    z.object({
      kind: z.literal("team"), person: z.string(), revision: z.string().optional(),
      shared: z.boolean(), recipient: z.string().optional(), items: z.array(z.string()),
    }),
  ]),
});
export type ArchiveSnapshot = z.infer<typeof snapshot>;
const record = snapshot.extend({ version: z.literal(1) });
const generation = z.string().uuid();

export function archiveJournal(dataDir: string) {
  const folder = join(dataDir, "archive-reads");
  const file = (id: string) => join(folder, generation.parse(id) + ".json");
  const finish = (id: string) => rmSync(file(id), { force: true });
  return {
    prepare(input: ArchiveSnapshot): string {
      const id = randomUUID();
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileAtomic(file(id), JSON.stringify(record.parse({ ...input, version: 1 })), { mode: 0o600 });
      return id;
    },
    finish,
    recover(apply: (id: string, value: ArchiveSnapshot) => void): number {
      let entries;
      try {
        entries = readdirSync(folder, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw error;
      }
      let failed = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const id = entry.name.slice(0, -5);
        try {
          const { version: _version, ...value } = record.parse(JSON.parse(readFileSync(file(id), "utf8")));
          apply(id, value);
          finish(id);
        } catch {
          failed++;
        }
      }
      return failed;
    },
  };
}

export function sameArchive(id: string, saved: ArchiveSnapshot, current: ArchiveSnapshot & {
  archiveReadId?: string | undefined;
  archivedAt?: number | undefined;
}): boolean {
  if (current.archiveReadId !== id || current.archivedAt === undefined || saved.threadId !== current.threadId
    || saved.target.kind !== current.target.kind || saved.target.id !== current.target.id
    || saved.newest !== current.newest || saved.cursor !== current.cursor
    || saved.viewer.person !== current.viewer.person) return false;
  if (saved.viewer.kind === "sole") return current.viewer.kind === "sole";
  return current.viewer.kind === "team" && saved.viewer.revision === current.viewer.revision
    && saved.viewer.shared === current.viewer.shared && saved.viewer.recipient === current.viewer.recipient;
}
