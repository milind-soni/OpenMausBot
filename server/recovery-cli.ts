import { createOwnerRecovery } from "./owner-recovery.ts";

export async function runOwnerRecovery(options: { dataDir: string; objectId?: string }, io: { log(line: string): void } = console): Promise<number> {
  if (!options.objectId) {
    console.error("recovery owner needs --object-id <entra-user-object-id>");
    return 2;
  }
  const recovery = await createOwnerRecovery({ dataDir: options.dataDir, objectId: options.objectId });
  io.log(`Owner recovery URL (valid for 10 minutes, one use):\n${recovery.url}`);
  return 0;
}
