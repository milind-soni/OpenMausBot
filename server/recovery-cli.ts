import { createOwnerRecovery } from "./owner-recovery.ts";

export async function runOwnerRecovery(options: { dataDir: string; objectId?: string; email?: string }, io: { log(line: string): void } = console): Promise<number> {
  if (!options.objectId || !options.email) {
    console.error("recovery owner needs --object-id <entra-user-object-id> and --email <profile-email>");
    return 2;
  }
  const recovery = await createOwnerRecovery({ dataDir: options.dataDir, objectId: options.objectId, email: options.email });
  io.log(`Owner recovery URL (valid for 10 minutes, one use):\n${recovery.url}`);
  return 0;
}
