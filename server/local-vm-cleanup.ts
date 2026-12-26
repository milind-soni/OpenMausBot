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

export function takeDesktopReceipts(bots: Owner[]) {
  const receipts = new Set<string>();
  for (const bot of bots) {
    if (bot?.desktopCleanupToken === undefined) continue;
    const value = bot.desktopCleanupToken;
    for (const token of Array.isArray(value) ? value : [value]) {
      const parsed = intent.shape.token.safeParse(token);
      if (parsed.success) receipts.add(parsed.data);
    }
    delete bot.desktopCleanupToken;
  }
  return receipts;
}

export function withDesktopReceipts<T extends Owner>(bots: T[], receipts: Set<string>) {
  if (!receipts.size || !bots.length) return bots;
  return [{ ...bots[0], desktopCleanupToken: [...receipts] }, ...bots.slice(1)];
}

export function saveDesktopDeletion(id: string | undefined, receipts: Set<string>, save: () => void) {
  if (id === undefined) return save();
  const { workspaceDir, label } = perBotLocalVmTarget(id);
  let directory: string;
  try { directory = identity(workspaceDir); } catch (error) {
    if (missing(error)) return save();
    throw error;
  }
  const pending = file(label, "pending");
  const token = randomUUID();
  writeFileAtomic(pending, JSON.stringify({ id, token, identity: directory }), { mode: 0o600 });
  receipts.add(token);
  try {
    save();
  } catch (error) {
    receipts.delete(token);
    forget(pending);
    throw error;
  }
  try {
    renameSync(pending, file(label, "committed"));
    receipts.delete(token);
  } catch {
    console.warn("Could not promote private desktop cleanup record");
  }
}

function readIntent(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) return;
  return intent.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function desktopRemoved(label: string, receipts: Set<string>) {
  if (receipts.size) {
    try {
      const record = readIntent(file(label, "pending"));
      if (record && perBotLocalVmTarget(record.id).label === label) receipts.delete(record.token);
    } catch (error) {
      if (!missing(error)) console.warn("Could not read private desktop cleanup record");
    }
  }
  forget(file(label, "committed"));
  forget(file(label, "pending"));
}

export function recoverDesktopDeletions(bots: Owner[], receipts = takeDesktopReceipts(bots)) {
  if (!bots.length || bots.some(bot => typeof bot?.id !== "string" || !bot.id)) return;
  let names: string[];
  try {
    if (!lstatSync(root).isDirectory()) return;
    names = readdirSync(root);
  } catch (error) {
    if (!missing(error)) console.warn("Could not read private desktop cleanup records");
    return;
  }
  if (!names.some(name => name.endsWith(".cleanup-pending"))) receipts.clear();
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.cleanup-(pending|committed)$/.test(name)) continue;
    let path = join(root, name);
    try {
      const record = readIntent(path);
      if (!record) continue;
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
        receipts.delete(record.token);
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
