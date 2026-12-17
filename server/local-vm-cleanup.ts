import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { perBotLocalVmTarget } from "./container-computer.ts";
import { DATA_DIR } from "./config.ts";

const intent = z.object({ id: z.string().min(1), identity: z.string(), token: z.string().uuid() }).strict();
type Owner = { id: string; desktopCleanupToken?: unknown };
const root = join(DATA_DIR, "vm-homes");
const file = (label: string, phase: "pending" | "committed") => join(root, label + ".cleanup-" + phase);

function identity(home: string) {
  if (dirname(home) !== root || !lstatSync(root).isDirectory()) throw new Error("Invalid private desktop root");
  const stat = lstatSync(home, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw new Error("Invalid private desktop directory");
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function forget(path: string) {
  try { unlinkSync(path); } catch (error) {
    if (!missing(error)) console.warn("Could not clear private desktop cleanup record");
  }
}

export function saveDesktopDeletion<T extends Owner>(id: string, bots: T[], save: (snapshot: T[]) => void) {
  const { workspaceDir, label } = perBotLocalVmTarget(id);
  let directory: string;
  try { directory = identity(workspaceDir); } catch (error) {
    if (missing(error)) return save(bots);
    throw error;
  }
  const pending = file(label, "pending");
  const token = randomUUID();
  writeFileAtomic(pending, JSON.stringify({ id, token, identity: directory }), { mode: 0o600 });
  try {
    // Only the persisted copy carries this receipt. It proves the deletion committed if interrupted before promotion.
    save(bots.map((bot, index) => index === 0 ? { ...bot, desktopCleanupToken: token } : bot));
  } catch (error) {
    forget(pending);
    throw error;
  }
  try { renameSync(pending, file(label, "committed")); } catch {
    console.warn("Could not promote private desktop cleanup record");
  }
}

export function desktopRemoved(label: string) {
  forget(file(label, "committed"));
  forget(file(label, "pending"));
}

export function recoverDesktopDeletions(bots: Owner[]) {
  const receipts = new Set<unknown>();
  for (const bot of bots) {
    if (bot?.desktopCleanupToken !== undefined) {
      receipts.add(bot.desktopCleanupToken);
      delete bot.desktopCleanupToken;
    }
  }
  if (!bots.length || bots.some(bot => typeof bot?.id !== "string" || !bot.id)) return;
  let names: string[];
  try {
    if (!lstatSync(root).isDirectory()) return;
    names = readdirSync(root);
  } catch (error) {
    if (!missing(error)) console.warn("Could not read private desktop cleanup records");
    return;
  }
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.cleanup-(pending|committed)$/.test(name)) continue;
    let path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 4096) continue;
      const record = intent.parse(JSON.parse(readFileSync(path, "utf8")));
      const { workspaceDir, label } = perBotLocalVmTarget(record.id);
      if (!name.startsWith(label + ".")) continue;
      if (bots.some(bot => perBotLocalVmTarget(bot.id).workspaceDir === workspaceDir)) {
        forget(path);
        continue;
      }
      if (name.endsWith("-pending")) {
        if (!receipts.has(record.token)) continue;
        const committed = file(label, "committed");
        renameSync(path, committed);
        path = committed;
      }
      if (identity(workspaceDir) === record.identity) rmSync(workspaceDir, { recursive: true, force: true });
      forget(path);
    } catch (error) {
      if (missing(error)) forget(path);
      else console.warn("Could not recover a private desktop deletion");
    }
  }
}
