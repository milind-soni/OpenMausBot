import { createPublicKey, randomUUID, type KeyObject } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type SpeechRegistration = { id: string; key: KeyObject };
type Enrollment = { account: string; device: string; publicKey: string };

export function speechDevices(db: DatabaseSync, consumeApproval: (request: Readonly<Enrollment>) => boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS speech_devices (
    account TEXT NOT NULL, device TEXT NOT NULL, registration TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL, PRIMARY KEY (account, device)
  ) STRICT`);
  const lookup = db.prepare("SELECT registration, public_key FROM speech_devices WHERE account = ? AND device = ?");
  const remove = db.prepare("DELETE FROM speech_devices WHERE account = ? AND device = ? AND registration = ?");
  const save = db.prepare(`INSERT INTO speech_devices (account, device, registration, public_key) VALUES (?, ?, ?, ?)
    ON CONFLICT(account, device) DO UPDATE SET registration = excluded.registration, public_key = excluded.public_key`);

  function register(account: string, device: string, key: KeyObject) {
    if (!account.trim() || !device.trim() || account.includes("\0") || device.includes("\0") ||
        key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("Invalid Mac registration");
    const publicKey = key.export({ type: "spki", format: "der" }).toString("base64");
    if (consumeApproval({ account, device, publicKey }) !== true) throw new Error("Account approval required");
    const id = randomUUID();
    save.run(account, device, id, publicKey);
    return id;
  }

  function find(account: string, device: string): SpeechRegistration | undefined {
    const row = lookup.get(account, device);
    if (typeof row?.registration !== "string" || typeof row.public_key !== "string") return;
    const key = createPublicKey({ key: Buffer.from(row.public_key, "base64"), type: "spki", format: "der" });
    return { id: row.registration, key };
  }

  function revoke(account: string, device: string, id: string) {
    return remove.run(account, device, id).changes === 1;
  }

  return { register, find, revoke };
}
