import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { speechDevices } from "./speech-devices.ts";

it("requires approval for the specific account, device and key, including replacement", () => {
  using db = new DatabaseSync(":memory:");
  const mac = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const expected = mac.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const devices = speechDevices(db, ({ account, device, publicKey }) =>
    account === "a" && device === "m" && publicKey === expected);
  const id = devices.register("a", "m", mac.publicKey);
  expect(() => devices.register("b", "m", mac.publicKey)).toThrow("approval");
  expect(() => devices.register("a", "n", mac.publicKey)).toThrow("approval");
  expect(() => devices.register("a", "m", other.publicKey)).toThrow("approval");
  expect(() => devices.register("a", "m", mac.privateKey)).toThrow("Invalid");
  expect(devices.find("a", "n")).toBeUndefined();
  expect(devices.find("b", "m")).toBeUndefined();
  expect(devices.revoke("b", "m", id)).toBe(false);
  expect(devices.find("a", "m")?.id).toBe(id);
});

it("persists both registration and revocation across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "speech-devices-"));
  const file = join(dir, "test.db");
  try {
    const { publicKey } = generateKeyPairSync("ed25519");
    const first = new DatabaseSync(file);
    const id = speechDevices(first, () => true).register("a", "m", publicKey);
    first.close();
    const second = new DatabaseSync(file);
    const devices = speechDevices(second, () => false);
    expect(devices.find("a", "m")?.key.equals(publicKey)).toBe(true);
    expect(devices.revoke("a", "m", id)).toBe(true);
    second.close();
    using last = new DatabaseSync(file);
    expect(speechDevices(last, () => false).find("a", "m")).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
