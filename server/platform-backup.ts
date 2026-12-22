import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { backupPlatform, readPlatformBackup } from "./platform/snapshot.ts";

async function main(args: string[]) {
  const [command, first, second, third] = args;
  if (command === "keygen" && args.length === 2) {
    writeFileSync(first, randomBytes(32), { mode: 0o600, flag: "wx" });
    return { created: true };
  }
  if (command === "verify" && args.length === 3) return readPlatformBackup(first, second);
  if (command === "backup" && args.length === 4) return backupPlatform(first, second, third);
  if (command === "restore" && args.length === 4) return readPlatformBackup(second, third, first);
  throw new Error("Usage: platform-backup keygen KEY | backup HOME KEY ARCHIVE | verify KEY ARCHIVE | restore HOME KEY ARCHIVE");
}

try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
catch (error) {
  console.error(error instanceof Error ? error.message : "Platform backup failed");
  process.exitCode = 1;
}
