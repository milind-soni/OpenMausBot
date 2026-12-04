import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { Store } from "./store.ts";

export function mcpTurnLive(store: Store, botId: string, threadId: string, groupId?: string): boolean {
  return groupId ? Boolean(store.bots.find((bot) => bot.id === botId) && store.groupByThread(threadId)?.id === groupId) : Boolean(store.taskByThread(botId, threadId));
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const BEARER_FILE = "bearer";
const LOCAL_OWNER = "local";

export function mcpAuthRoot(dataDir: string): string {
  return join(dataDir, "mcp-auth");
}

export function mcpAuthBotFolder(dataDir: string, botId: string | undefined): string {
  return join(mcpAuthRoot(dataDir), digest(botId ?? ""));
}

export function mcpAuthThreadFolder(dataDir: string, botId: string | undefined, threadId: string): string {
  return join(mcpAuthBotFolder(dataDir, botId), digest(threadId));
}

/** Per-owner bearer files: two members in one conversation cannot overwrite each other's token. */
export function mcpAuthOwnerFolder(dataDir: string, botId: string | undefined, threadId: string, owner: string = LOCAL_OWNER): string {
  return join(mcpAuthThreadFolder(dataDir, botId, threadId), digest(owner));
}

/** One server's own folder, so a box can bind just the server it runs, never the owner folder's other servers. */
export function mcpAuthServerFolder(dataDir: string, botId: string | undefined, threadId: string, owner: string, name: string): string {
  return join(mcpAuthOwnerFolder(dataDir, botId, threadId, owner), digest(name));
}

export function mcpAuthFile(dataDir: string, botId: string | undefined, threadId: string, name: string, owner: string = LOCAL_OWNER): string {
  return join(mcpAuthServerFolder(dataDir, botId, threadId, owner, name), BEARER_FILE);
}

/** undefined: no file named; null: absent, unreadable, or empty, so the proxy sends no Authorization rather than a stale
 * header captured when its session started. */
export function readMcpAuthorization(path: string | undefined): string | null | undefined {
  if (!path) return undefined;
  try {
    const value = readFileSync(path, "utf8").trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

/** Atomic; `current` false means a sign-out or replacement landed after the fetch, so remove the file instead of
 * materializing a revoked token. */
export function writeMcpAuthorization(path: string, value: string | undefined, current?: () => boolean): void {
  if (current && !current()) {
    rmSync(path, { force: true });
    return;
  }
  const next = value ?? "";
  try {
    if (readFileSync(path, "utf8") === next) return;
  } catch {}
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, next, { mode: 0o600, durable: false });
}

function entries(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Deletes files only: a bind-mounted folder must keep its inode, or a later rewrite is invisible to the live box. */
function removeFiles(folder: string): void {
  for (const entry of entries(folder)) rmSync(join(folder, entry.name), { force: true });
}

function clearServerFolders(ownerFolder: string): void {
  for (const entry of entries(ownerFolder)) {
    const path = join(ownerFolder, entry.name);
    if (entry.isDirectory()) removeFiles(path);
    else rmSync(path, { force: true });
  }
}

function clearOwnerFolders(folder: string): void {
  for (const entry of entries(folder)) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) clearServerFolders(path);
    else rmSync(path, { force: true });
  }
}

export function forgetMcpServerAuthorization(dataDir: string, name: string, owner: string = LOCAL_OWNER): void {
  const root = mcpAuthRoot(dataDir), file = digest(name), own = digest(owner);
  for (const bot of entries(root)) {
    if (!bot.isDirectory()) continue;
    for (const thread of entries(join(root, bot.name))) {
      if (thread.isDirectory()) rmSync(join(root, bot.name, thread.name, own, file, BEARER_FILE), { force: true });
    }
  }
}

export function forgetMcpThreadAuthorization(dataDir: string, threadId: string): void {
  const root = mcpAuthRoot(dataDir), thread = digest(threadId);
  for (const bot of entries(root)) {
    if (bot.isDirectory()) clearOwnerFolders(join(root, bot.name, thread));
  }
}

export function forgetMcpBotAuthorization(dataDir: string, botId: string): void {
  const folder = mcpAuthBotFolder(dataDir, botId);
  for (const entry of entries(folder)) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) clearOwnerFolders(path);
    else rmSync(path, { force: true });
  }
}

export function forgetMcpOwnerAuthorization(dataDir: string, owner: string): void {
  const root = mcpAuthRoot(dataDir), own = digest(owner);
  for (const bot of entries(root)) {
    if (!bot.isDirectory()) continue;
    for (const thread of entries(join(root, bot.name))) {
      if (thread.isDirectory()) clearServerFolders(join(root, bot.name, thread.name, own));
    }
  }
}

/** A server's removal drops it for every owner; a sign-out must never use this. */
export function forgetMcpServerEverywhere(dataDir: string, name: string): void {
  const root = mcpAuthRoot(dataDir), file = digest(name);
  for (const bot of entries(root)) {
    if (!bot.isDirectory()) continue;
    for (const thread of entries(join(root, bot.name))) {
      if (!thread.isDirectory()) continue;
      for (const owner of entries(join(root, bot.name, thread.name))) {
        if (owner.isDirectory()) rmSync(join(root, bot.name, thread.name, owner.name, file, BEARER_FILE), { force: true });
      }
    }
  }
}

/** Removes only the bearer files that still carry `value`: a deleted personal key must not take an OAuth bearer with it. */
export function forgetMcpAuthorizationValue(dataDir: string, name: string, owner: string, value: string): void {
  if (!value) return;
  const root = mcpAuthRoot(dataDir), file = digest(name), own = digest(owner);
  for (const bot of entries(root)) {
    if (!bot.isDirectory()) continue;
    for (const thread of entries(join(root, bot.name))) {
      if (!thread.isDirectory()) continue;
      const path = join(root, bot.name, thread.name, own, file, BEARER_FILE);
      try {
        if (readFileSync(path, "utf8") === value) rmSync(path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
  }
}
