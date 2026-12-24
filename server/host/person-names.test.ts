import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { personKey } from "../person-key.ts";
import { personOf } from "../replies.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { cleanDisplayName, createOwnerDevices, createPersonNames, isOwnerDeviceSession, seedFromPairing, selfHostedMember } from "./person-names.ts";

const writes = vi.hoisted(() => ({ fail: 0 }));
vi.mock("../atomic.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../atomic.ts")>();
  return { ...real, writeFileAtomic: (...args: Parameters<typeof real.writeFileAtomic>) => {
    if (writes.fail > 0) { writes.fail -= 1; throw new Error("no room on the disk"); }
    return real.writeFileAtomic(...args);
  } };
});

const dirs: string[] = [];
afterEach(async () => { writes.fail = 0; for (const dir of dirs.splice(0)) await removeTempDir(dir); });
const dataDir = () => { const dir = mkdtempSync(join(tmpdir(), "omb-person-names-")); dirs.push(dir); return dir; };

describe("a name a person chooses on a self-hosted server", () => {
  it("is trimmed, 1 to 60 characters, and never holds a control character", () => {
    expect(cleanDisplayName("  Grace Hopper ")).toBe("Grace Hopper");
    expect(cleanDisplayName("   ")).toBeNull();
    expect(cleanDisplayName("x".repeat(60))).toBe("x".repeat(60));
    expect(cleanDisplayName("x".repeat(61))).toBeNull();
    expect(cleanDisplayName("😀".repeat(60)), "counted in characters, not UTF-16 units").toBe("😀".repeat(60));
    expect(cleanDisplayName("Grace\nHopper")).toBeNull();
    expect(cleanDisplayName("Grace\u0007")).toBeNull();
    expect(cleanDisplayName("José Ñúñez")).toBe("José Ñúñez");
  });

  it("belongs to the address on every device signed in with it, or to the one device without one", () => {
    const names = createPersonNames(dataDir());
    names.save({ id: "laptop", email: "Grace@Example.test" }, "Grace");
    expect(names.of({ id: "phone", email: "grace@example.test" })).toBe("Grace");
    names.save({ id: "tablet" }, "Ada");
    expect(names.of({ id: "tablet" })).toBe("Ada");
    expect(names.of({ id: "other-device" })).toBeNull();
    expect(names.byKey(personKey({ id: "tablet" }))).toBe("Ada");
    expect(names.byKey(undefined)).toBeNull();
    names.save({ id: "tablet" }, null);
    expect(names.of({ id: "tablet" })).toBeNull();
  });

  it("is kept in a file only its owner can read, and read back on the next start", () => {
    const dir = dataDir();
    createPersonNames(dir).save({ id: "s1", email: "grace@example.test" }, "Grace");
    const file = join(dir, "person-names.json");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(JSON.parse(readFileSync(file, "utf8")))).not.toContain("grace@example.test");
    expect(createPersonNames(dir).of({ id: "s2", email: "grace@example.test" })).toBe("Grace");
  });

  it("keeps the live name when the write fails, so a name nobody can read back is never in use", () => {
    const dir = dataDir();
    const names = createPersonNames(dir);
    names.save({ id: "s1", email: "grace@example.test" }, "Grace");
    writes.fail = 1;
    expect(() => names.save({ id: "s1", email: "grace@example.test" }, "Hopper")).toThrow();
    expect(names.of({ id: "s1", email: "grace@example.test" }), "the name that is on disk").toBe("Grace");
    expect(createPersonNames(dir).of({ id: "s1", email: "grace@example.test" })).toBe("Grace");
    names.save({ id: "s1", email: "grace@example.test" }, "Hopper");
    expect(createPersonNames(dir).of({ id: "s1", email: "grace@example.test" })).toBe("Hopper");
  });

  it("drops a name in the file that would not be accepted now", () => {
    const dir = dataDir();
    writeFileSync(join(dir, "person-names.json"), JSON.stringify({ v: 1, names: { [personKey({ id: "a" })]: "Bad\u0000", [personKey({ id: "b" })]: 7 } }));
    const names = createPersonNames(dir);
    expect(names.of({ id: "a" })).toBeNull();
    expect(names.of({ id: "b" })).toBeNull();
  });

  it("names each line in a turn by its sender's chosen name, and every other line by the profile's", () => {
    const names = createPersonNames(dataDir());
    expect(names.lineNames("Ada Lovelace")).toBe("Ada Lovelace");
    names.save({ id: "s1", email: "grace@example.test" }, "Grace");
    const lineNames = names.lineNames("Ada Lovelace");
    expect(personOf(lineNames, { sender: { name: "Grace", id: personKey({ id: "", email: "grace@example.test" }) } })).toBe("Grace");
    expect(personOf(lineNames, { sender: { name: "Chrome on Mac", id: personKey({ id: "s9" }) } })).toBe("Ada Lovelace");
    expect(personOf(lineNames, {})).toBe("Ada Lovelace");
  });
});

describe("the name an admin gives a pairing code", () => {
  const client = { id: "phone-1", scopes: ["client" as const] };

  it("names the person a chat-only device opens for, while the session keeps its device label", () => {
    const names = createPersonNames(dataDir());
    seedFromPairing(names, client, " Jessica ");
    expect(names.of(client)).toBe("Jessica");
  });

  it("seeds nothing for an empty, blank, or control-character label", () => {
    for (const label of ["", "   ", "Jessi\nca", "Jessica\u0007", "x".repeat(61)]) {
      const names = createPersonNames(dataDir());
      seedFromPairing(names, client, label);
      expect(names.of(client)).toBeNull();
    }
  });

  it("never names an admin, whose name is the server profile's", () => {
    const names = createPersonNames(dataDir());
    seedFromPairing(names, { id: "owner", scopes: ["admin", "client"] }, "Ada Lovelace");
    expect(names.of({ id: "owner" })).toBeNull();
  });

  it("never seeds by address: a signed-in person is called by their own name", () => {
    const names = createPersonNames(dataDir());
    seedFromPairing(names, { id: "laptop", email: "grace@example.test", scopes: ["client"] }, "Grace");
    expect(names.of({ id: "phone", email: "grace@example.test" })).toBeNull();
  });

  it("keeps a name the person already chose", () => {
    const names = createPersonNames(dataDir());
    names.save(client, "Jessica Alba");
    seedFromPairing(names, client, "Jessica");
    expect(names.of(client)).toBe("Jessica Alba");
  });

  it("logs and does not throw when saving the seeded name fails", () => {
    const failing = { ...createPersonNames(dataDir()), save() { throw new Error("disk full"); } };
    expect(() => seedFromPairing(failing, client, "Jessica")).not.toThrow();
  });
});

describe("who the one profile in Settings belongs to on a self-hosted server", () => {
  const PROFILE = "Boss@Example.test";

  it("a request without an address is the owner's: the desktop, and a device paired with a code", () => {
    expect(selfHostedMember(null, PROFILE)).toBe(false);
    expect(selfHostedMember(undefined, PROFILE)).toBe(false);
    expect(selfHostedMember({}, PROFILE)).toBe(false);
    expect(selfHostedMember({ email: "   " }, PROFILE)).toBe(false);
  });

  it("the address the server's profile names is the owner's, whatever its case or spacing", () => {
    for (const email of ["boss@example.test", "BOSS@EXAMPLE.TEST", "  Boss@Example.test  "]) {
      expect(selfHostedMember({ email }, PROFILE)).toBe(false);
    }
    expect(selfHostedMember({ email: "boss@example.test" }, "  BOSS@example.test ")).toBe(false);
  });

  it("every other signed-in person is a member, an invited admin too", () => {
    expect(selfHostedMember({ email: "jo@example.test" }, PROFILE)).toBe(true);
    expect(selfHostedMember({ email: "boss@example.test.evil" }, PROFILE), "a lookalike address is not the owner").toBe(true);
  });

  it("the sign-in list's one admin is the owner too, though the profile names another address", () => {
    // An owner who signs in as the server's one admin with another address than the one they typed into their profile
    // keeps the server's one profile after an update, whatever their case or spacing.
    for (const email of ["me@work.test", "ME@WORK.TEST", "  Me@Work.test "]) {
      expect(selfHostedMember({ email }, PROFILE, "me@work.test")).toBe(false);
    }
    expect(selfHostedMember({ email: "me@work.test" }, PROFILE, " ME@work.test ")).toBe(false);
    expect(selfHostedMember({ email: "boss@example.test" }, PROFILE, "me@work.test"), "the profile's own address still is").toBe(false);
    expect(selfHostedMember({ email: "jo@example.test" }, PROFILE, "me@work.test"), "anyone else is still a member").toBe(true);
    expect(selfHostedMember({ email: "me@work.test" }, PROFILE, undefined), "no one admin named: a member as before").toBe(true);
  });

  it("with no address in the server's profile nobody is a member: the one profile stays everyone's", () => {
    expect(selfHostedMember({}, "")).toBe(false);
    expect(selfHostedMember({ email: "boss@example.test" }, "")).toBe(false);
    expect(selfHostedMember({ email: "jo@example.test" }, "")).toBe(false);
    expect(selfHostedMember({ email: "jo@example.test" }, undefined)).toBe(false);
    expect(selfHostedMember({ email: "jo@example.test" }, "   ")).toBe(false);
  });
});

describe("the server's own devices", () => {
  const ADMIN = ["admin" as const];
  const CLIENT = ["client" as const];
  const PHONE = { id: "s-phone", scopes: ADMIN };
  const LAPTOP = { id: "s-laptop", email: "boss@example.invalid", scopes: ADMIN };
  const phoneKey = personKey(PHONE);
  const file = (dir: string) => join(dir, "people", "owner-devices.json");

  it("answers no until a live session of the server's own person holds the key, and records it when one does", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    expect(devices.ownDevice(phoneKey, []), "no session: not a device of the server's own").toBe(false);
    expect(existsSync(file(dir)), "and nothing is written for an answer of no").toBe(false);
    expect(devices.ownDevice(personKey(LAPTOP), [LAPTOP]), "an address signed in is a person, not a device").toBe(false);
    expect(devices.ownDevice(phoneKey, [LAPTOP, PHONE])).toBe(true);
    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ keys: [phoneKey] });
  });

  it("answers for an address by the person it belongs to, never by this rule", () => {
    expect(isOwnerDeviceSession({ email: "boss@example.invalid", scopes: ADMIN }), "an admin with an address").toBe(false);
    expect(isOwnerDeviceSession({ email: "boss@example.invalid", audience: "own", scopes: ADMIN }), "even on their own computer").toBe(false);
    expect(selfHostedMember({ email: "boss@example.invalid" }, "boss@example.invalid"), "the address the profile names is the owner's").toBe(false);
    expect(selfHostedMember({ email: "sam@example.invalid" }, "boss@example.invalid"), "another address is a member's").toBe(true);
  });

  it("takes an admin with no address as the server's own, whatever the link was marked", () => {
    const dir = dataDir();
    expect(isOwnerDeviceSession({ scopes: ADMIN }), "an unmarked link").toBe(true);
    expect(isOwnerDeviceSession({ audience: "own", scopes: ADMIN }), "a link made for a device of their own").toBe(true);
    expect(createOwnerDevices(dir).ownDevice(phoneKey, [PHONE])).toBe(true);
    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ keys: [phoneKey] });
  });

  it("keeps the key after its session is revoked, so a conversation the device started stays the server's own", () => {
    const dir = dataDir();
    const own = { id: "s-own-chat", audience: "own" as const, scopes: CLIENT };
    const ownKey = personKey(own);
    const devices = createOwnerDevices(dir);
    expect(devices.ownDevice(ownKey, [own])).toBe(true);
    expect(devices.ownDevice(ownKey, []), "the session is gone; the attribution is not").toBe(true);
    expect(createOwnerDevices(dir).ownDevice(ownKey, []), "and it is read back on the next start").toBe(true);
  });

  it("is kept sorted and unique, in a file only its owner can read", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    const second = { id: "a-tablet", scopes: ADMIN };
    for (const session of [PHONE, second, PHONE]) expect(devices.ownDevice(personKey(session), [session])).toBe(true);
    const keys = (JSON.parse(readFileSync(file(dir), "utf8")) as { keys: string[] }).keys;
    expect(keys).toEqual([...new Set(keys)].sort());
    expect(keys).toHaveLength(2);
    if (process.platform !== "win32") expect(statSync(file(dir)).mode & 0o777).toBe(0o600);
  });

  it("keeps a device whose record could not be written, and writes it on the next call", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    const phoneKey = personKey(PHONE);
    writes.fail = 1;
    expect(devices.ownDevice(phoneKey, [PHONE]), "the device is the server's own whether or not the record reached disk").toBe(true);
    expect(existsSync(file(dir)), "nothing was written").toBe(false);
    expect(devices.ownDevice(phoneKey, []), "and it is still answered for from memory").toBe(true);
    expect(JSON.parse(readFileSync(file(dir), "utf8")), "the retry saved it").toEqual({ keys: [phoneKey] });
    expect(createOwnerDevices(dir).ownDevice(phoneKey, []), "so a restart still knows it").toBe(true);
  });

  it("is nobody when someone else shares this computer: a guest's session is not a device of the server's own", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    const guests = [{ id: "s-guest", audience: "guest" as const, scopes: CLIENT }, { id: "s-guest-admin", audience: "guest" as const, scopes: ADMIN }];
    for (const guest of guests) {
      expect(isOwnerDeviceSession(guest), guest.id).toBe(false);
      expect(devices.ownDevice(personKey(guest), [guest]), "their conversations are their own, not the server's").toBe(false);
    }
    expect(existsSync(file(dir)), "and nothing of theirs is written down").toBe(false);
  });

  it("counts a device the person shared to their own devices, chat-only or not", () => {
    const dir = dataDir();
    const own = { id: "s-own-chat", audience: "own" as const, scopes: CLIENT };
    expect(isOwnerDeviceSession(own)).toBe(true);
    expect(createOwnerDevices(dir).ownDevice(personKey(own), [own])).toBe(true);
    expect(JSON.parse(readFileSync(file(dir), "utf8"))).toEqual({ keys: [personKey(own)] });
  });

  it("is not an unmarked pairing code that reaches no further than chat, whoever redeemed it", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    const others = [{ id: "s-paired-other", scopes: CLIENT }, { id: "s-paired-own-unmarked", scopes: CLIENT }, { id: "s-token", token: true as const, scopes: CLIENT }, { id: "s-team", teamRole: "member" as const, scopes: CLIENT }, { id: "s-vouched", owner: "boss@example.invalid", scopes: CLIENT }];
    for (const session of others) {
      expect(isOwnerDeviceSession(session), session.id).toBe(false);
      expect(devices.ownDevice(personKey(session), [session]), session.id).toBe(false);
    }
    expect(existsSync(file(dir))).toBe(false);
    const marked = { id: "s-paired-own-marked", audience: "own" as const, scopes: CLIENT };
    expect(isOwnerDeviceSession(marked), "the same code, marked as the person's own device").toBe(true);
  });

  it("asks nothing of a session beyond its address, its link and its scope", () => {
    const dir = dataDir();
    const devices = createOwnerDevices(dir);
    const admins = [{ id: "s-token-admin", token: true as const, scopes: ADMIN }, { id: "s-team-admin", teamRole: "member" as const, scopes: ADMIN }, { id: "s-vouched-admin", owner: "boss@example.invalid", scopes: ADMIN }];
    for (const session of admins) {
      expect(isOwnerDeviceSession(session), session.id).toBe(true);
      expect(devices.ownDevice(personKey(session), [session]), session.id).toBe(true);
    }
    expect((JSON.parse(readFileSync(file(dir), "utf8")) as { keys: string[] }).keys).toHaveLength(3);
  });

  it("starts empty when the record cannot be read, rather than refusing to answer", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "people"), { recursive: true });
    writeFileSync(file(dir), "{ broken");
    const devices = createOwnerDevices(dir);
    expect(devices.ownDevice(phoneKey, [])).toBe(false);
    expect(devices.ownDevice(phoneKey, [PHONE])).toBe(true);
  });
});
