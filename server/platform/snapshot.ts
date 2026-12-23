import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { snapshotDatabase } from "../workspace-backup-databases.ts";
import type { Entry } from "./journal.ts";

const format = Buffer.from("OMBPLAT1");
const headerSize = format.length + 12;
const tagSize = 16;
const privateFile = { mode: 0o600, flag: "wx" };
const settings = z.object({
  version: z.literal(1),
  bots: z.array(z.object({
    botId: z.string(),
    platform: z.object({ id: z.string().uuid(), tenant: z.string().optional() }).optional(),
  })),
});

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function loadKey(file: string) {
  const info = lstatSync(file);
  ensure(info.isFile() && info.size === 32 && (process.platform === "win32" || !(info.mode & 0o077)), "Expected a private 32-byte key file");
  return readFileSync(file);
}

function workspace(home: string, key: string, archive: string) {
  const root = realpathSync(home);
  for (const file of [realpathSync(key), realpathSync(dirname(archive))]) {
    ensure(file !== root && !file.startsWith(root + sep), "Keep keys and archives outside the workspace");
  }
  const directory = join(root, "platform-v1");
  if (existsSync(directory)) ensure(lstatSync(directory).isDirectory(), "Invalid platform directory");
  return directory;
}

function publish(source: string, destination: string) {
  // Windows refuses to flush a descriptor opened read-only.
  const fd = openSync(source, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  linkSync(source, destination);
  if (process.platform === "win32") return;
  const directory = openSync(dirname(destination), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function check(db: DatabaseSync) {
  ensure(db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok", "Journal integrity check failed");
  ensure(!db.prepare("PRAGMA foreign_key_check").get(), "Broken journal references");
  const counts = db.prepare("SELECT count(*) AS installations, min(backupAt) AS at, min(held) AS held, count(p.installation) AS guarded FROM installations i LEFT JOIN protection p ON i.id=p.installation").get();
  ensure(counts && Number(counts.installations) > 0 && counts.held === 1 && counts.installations === counts.guarded && counts.at, "Invalid restoration hold");
  const runs = db.prepare("SELECT count(*) AS total, count(*) FILTER (WHERE state='executing') AS uncertain FROM runs").get();
  return { snapshotAt: Number(counts.at), installations: Number(counts.installations), runs: Number(runs?.total), executing: Number(runs?.uncertain) };
}

function checkTarget(db: DatabaseSync, home: string) {
  const { bots } = settings.parse(JSON.parse(readFileSync(join(home, "bot-api.json"), "utf8")));
  const installed = bots.filter(bot => bot.platform);
  // A held installation without a tenant whose Bot API was switched off: only the journal names it, until `recover`.
  const rows = db.prepare("SELECT i.id,i.bot,b.tenant,p.held FROM installations i LEFT JOIN bindings b ON i.bot=b.bot " +
    "LEFT JOIN protection p ON p.installation=i.id").all()
    .filter(row => row.held !== 1 || row.tenant !== null || installed.some(item => item.botId === row.bot));
  ensure(installed.length === rows.length, "Installation count mismatch");
  for (const row of rows) {
    const target = installed.find(item => item.botId === row.bot)?.platform;
    const binding = target?.tenant ? createHash("sha256").update(target.tenant).digest("hex") : null;
    ensure(target && row.id === target.id && row.tenant === binding, "Installation or tenant mismatch");
  }
}

function suspend(db: DatabaseSync, at: number) {
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT OR IGNORE INTO protection(installation,generation) SELECT id,'' FROM installations");
  db.prepare("UPDATE protection SET held=1,backupAt=?").run(at);
  const write = db.prepare("UPDATE runs SET state=?,updated=?,data=? WHERE id=?");
  const event = db.prepare("INSERT INTO changes(runId,installation,status,at) VALUES(?,?,?,?)");
  const rows = db.prepare("SELECT id,installation,data FROM runs WHERE state IN ('approved','executing','starting','running','operator_required')").all();
  for (const row of rows) {
    const entry = JSON.parse(String(row.data)) as Entry;
    if (entry.run.status === "executing") {
      entry.reviewAfterFinish = true;
    } else {
      entry.run.status = entry.run.kind === "action" ? "review" : "failed";
      delete entry.run.decisionAt;
      entry.run.updatedAt = at;
      event.run(row.id, row.installation, entry.run.status, at);
    }
    write.run(entry.run.status, entry.run.updatedAt, JSON.stringify(entry), row.id);
  }
  db.exec("COMMIT");
}

async function decrypt(key: Buffer, archive: string, out: string) {
  const stat = lstatSync(archive);
  ensure(stat.isFile() && stat.size > headerSize + tagSize, "Invalid archive");
  const header = Buffer.alloc(headerSize);
  const tag = Buffer.alloc(tagSize);
  const fd = openSync(archive, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
    readSync(fd, tag, 0, tag.length, stat.size - tagSize);
    ensure(format.equals(header.subarray(0, format.length)), "Unknown archive version");
    const cipher = createDecipheriv("aes-256-gcm", key, header.subarray(format.length));
    cipher.setAAD(header);
    cipher.setAuthTag(tag);
    // Unauthenticated bytes stay in a private staging folder until finalization succeeds.
    await pipeline(createReadStream(archive, { fd, autoClose: false, start: headerSize, end: stat.size - tagSize - 1 }),
      cipher, createWriteStream(out, { mode: 0o600, flags: "wx" }));
  } finally { closeSync(fd); }
  const db = new DatabaseSync(out, { readOnly: true });
  try { return check(db); } finally { db.close(); }
}

export async function backupPlatform(home: string, keyFile: string, archive: string) {
  const directory = workspace(home, keyFile, archive);
  const key = loadKey(keyFile);
  const tmp = mkdtempSync(join(directory, ".omb-backup-"));
  let output: string | undefined;
  const at = Date.now();
  try {
    const copy = join(tmp, "snapshot");
    output = mkdtempSync(join(dirname(resolve(archive)), ".omb-backup-"));
    const encrypted = join(output, "archive");
    await snapshotDatabase(directory, "runs.db", copy);
    const db = new DatabaseSync(copy);
    let ids;
    try {
      checkTarget(db, home);
      suspend(db, at);
      check(db);
      ids = db.prepare("SELECT id FROM installations").all();
    } finally { db.close(); }
    const iv = randomBytes(12);
    const header = Buffer.concat([format, iv]);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(header);
    writeFileSync(encrypted, header, privateFile);
    await pipeline(createReadStream(copy), cipher, createWriteStream(encrypted, { flags: "a" }));
    writeFileSync(encrypted, cipher.getAuthTag(), { flag: "a" });
    const result = await decrypt(key, encrypted, join(tmp, "verified"));
    publish(encrypted, archive);
    ensure(lstatSync(join(directory, "runs.db")).isFile(), "Source journal no longer available");
    const source = new DatabaseSync(join(directory, "runs.db"), { timeout: 5000 });
    try {
      const record = source.prepare("UPDATE protection SET backupAt=? WHERE installation=? AND (backupAt IS NULL OR backupAt < ?)");
      for (const row of ids) record.run(at, row.id, at);
    } finally { source.close(); }
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    if (output) rmSync(output, { recursive: true, force: true });
  }
}

export async function readPlatformBackup(keyFile: string, archive: string, restoreHome?: string) {
  const key = loadKey(keyFile);
  const directory = restoreHome === undefined ? undefined : workspace(restoreHome, keyFile, archive);
  if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(directory ?? tmpdir(), ".omb-restore-"));
  try {
    const copy = join(tmp, "verified");
    const result = await decrypt(key, archive, copy);
    if (directory && restoreHome !== undefined) {
      const db = new DatabaseSync(copy, { readOnly: true });
      try { checkTarget(db, restoreHome); } finally { db.close(); }
      const target = join(directory, "runs.db");
      for (const suffix of ["", "-wal", "-shm", "-journal"]) ensure(!existsSync(target + suffix), "Refusing to overwrite an existing journal or sidecar");
      publish(copy, target);
    }
    return result;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
