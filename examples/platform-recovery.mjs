import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../dist-server/platform-backup.js", import.meta.url));
const command = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...args])).stdout);

export async function drill(source) {
  const root = mkdtempSync(join(tmpdir(), "omb-platform-drill-"));
  try {
    const key = join(root, "key");
    const archive = join(root, "encrypted");
    const home = join(root, "recovered");
    mkdirSync(home, { mode: 0o700 });
    copyFileSync(join(source, "bot-api.json"), join(home, "bot-api.json"));
    await command("keygen", key);
    const saved = await command("backup", source, key, archive);
    assert.deepEqual(await command("verify", key, archive), saved);
    assert.deepEqual(await command("restore", home, key, archive), saved);
    const db = new DatabaseSync(join(home, "platform-v1", "runs.db"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT held FROM protection").get().held, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM runs WHERE state='completed'").get().n, 2);
    } finally { db.close(); }
    console.log("Verified encrypted backup and isolated restore with recovery hold", saved);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
